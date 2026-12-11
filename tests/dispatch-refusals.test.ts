import { randomBytes } from "node:crypto";
import { existsSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { dispatch } from "../src/commands/dispatch.ts";
import { host } from "../src/commands/host.ts";
import { calls } from "./fakes.ts";
import { describe, expect, it } from "vitest";
import { runnerFixture } from "./runner-fixture.ts";

// What ctrl dispatch refuses, and how it says what to do instead.
describe("ctrl dispatch refusals", { timeout: 60_000 }, () => {
  const t = runnerFixture({ dispatch, host });
  const { approve, bd, ctrl, draft, issue, posted } = t;

  it("stops with the way out when the run's runner does not start", async () => {
    const id = await draft({ title: "Runner that never starts" });
    await approve(id);
    const result = await ctrl(["dispatch", "todo-app", id], { env: { RUNNER_DOWN: "1" } });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("did not start within 2 s. See the workerd tab");
    expect(result.stderr).toContain(`ctrl close todo-app ${id} --keep-open`);
    expect(posted()).toHaveLength(0);
    // Recorded, so close --keep-open finds the runner to clean up.
    expect(issue(id)).toMatchObject({ status: "building", metadata: { run_host: "local" } });
  });

  it("refuses before submitting when the project has no git user.email", async () => {
    const id = await draft({ title: "No git identity" });
    await approve(id);
    t.sh(t.store, "git", ["config", "--unset", "user.email"]);
    try {
      const result = await ctrl(["dispatch", "todo-app", id]);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("has no user.email");
      expect(result.stderr).toContain("config user.email");
      expect(issue(id)).toMatchObject({ status: "open" });
      expect(posted()).toHaveLength(0);
      expect(calls(t.bin).filter((line) => line.includes("workspace create"))).toEqual([]);
    } finally {
      t.sh(t.store, "git", ["config", "user.email", "test@example.test"]);
    }
  });

  it("refuses a base whose snapshot is too large before submitting, naming the size and the limit", async () => {
    const id = await draft({ title: "Large base" });
    await approve(id);
    const staging = t.sh(t.store, "git", ["rev-parse", "HEAD"]);
    // Random bytes do not compress: 24 MiB is 32 MiB in base64, over the runner's 31 MiB.
    writeFileSync(join(t.store, "video.bin"), randomBytes(24 * 2 ** 20));
    t.sh(t.store, "git", ["add", "video.bin"]);
    t.sh(t.store, "git", ["commit", "-q", "-m", "large"]);
    try {
      const large = t.sh(t.store, "git", ["rev-parse", "HEAD"]);
      const result = await ctrl(["dispatch", "todo-app", id, "--base", large]);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain(
        `todo-app's base snapshot at ${large.slice(0, 7)} is too large`,
      );
      expect(result.stderr).toMatch(
        /the submission is 32\.\d MiB, and the runner accepts at most 31\.0 MiB/,
      );
      expect(issue(id)).toMatchObject({ status: "open" });
      expect(posted()).toHaveLength(0);
      expect(calls(t.bin).filter((line) => line.includes("workspace create"))).toEqual([]);
    } finally {
      t.sh(t.store, "git", ["reset", "-q", "--hard", staging]);
    }
  });

  it("refuses before creating anything when Docker is not running", async () => {
    const id = await draft({ title: "No Docker" });
    await approve(id);
    const before = existsSync(t.runnerDir) ? readdirSync(t.runnerDir).sort() : [];
    const result = await ctrl(["dispatch", "todo-app", id], { env: { DOCKER_DOWN: "1" } });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(
      "Docker isn't running on local. Start it, then dispatch again.",
    );
    expect(issue(id)).toMatchObject({ status: "open" });
    expect(issue(id).metadata?.run_id).toBeUndefined();
    expect(calls(t.bin).filter((line) => line.includes("workspace create"))).toEqual([]);
    expect(existsSync(t.runnerDir) ? readdirSync(t.runnerDir).sort() : []).toEqual(before);
  });

  it("asks the other host through ctrl host whether Docker is running", async () => {
    const id = await draft({ title: "No Docker on remote-host" });
    await approve(id);
    const result = await ctrl(["dispatch", "todo-app", id, "--host", "remote-host"], {
      env: { DOCKER_DOWN: "1" },
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("Docker isn't running on remote-host.");
    // The POSIX probe goes through sh -c, so it runs whatever the remote login shell is.
    expect(
      calls(t.bin).some((line) =>
        /^ssh -o BatchMode=yes remote-host sh -c .*'host' 'docker'$/.test(line),
      ),
    ).toBe(true);
    expect(issue(id).status).toBe("open");
  });

  it("stops at once with the tab's error, and a dispatch after the tab's retry reuses the run", async () => {
    const id = await draft({ title: "Runner that fails" });
    await approve(id);
    const failed = await ctrl(["dispatch", "todo-app", id], {
      env: { RUNNER_FAIL: "Building the sandbox image failed: no space", CTRL_RUNNER_WAIT: "60" },
    });
    expect(failed.status).toBe(1);
    expect(failed.stderr).toContain("Building the sandbox image failed: no space");
    expect(failed.stderr).toContain(
      "Fix it, then press Enter in the run's workerd tab, and dispatch again.",
    );
    const { run_id: runId, run_workspace: workspace } = issue(id).metadata!;
    expect(issue(id).status).toBe("open");
    writeFileSync(
      join(t.bin, "workspaces.json"),
      JSON.stringify([{ workspace_id: workspace, label: runId }]),
    );
    // The tab's retry removes the file and starts the runner.
    t.sh(t.root, "bash", [join(t.bin, "fake-workerd"), runId].map(String));
    const retried = await ctrl(["dispatch", "todo-app", id]);
    expect(retried.status, retried.stderr).toBe(0);
    expect(JSON.parse(retried.stdout)).toMatchObject({ runId, workspace });
    expect(calls(t.bin).filter((line) => line.includes("workspace create"))).toHaveLength(1);
  });

  it("reads the failure through ctrl host on another host", async () => {
    const id = await draft({ title: "Failure on remote-host" });
    await approve(id);
    const result = await ctrl(["dispatch", "todo-app", id, "--host", "remote-host"], {
      env: { RUNNER_FAIL: "no secret", CTRL_RUNNER_WAIT: "60", OR_RUNNER_DIR: t.runnerDir },
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("no secret");
    expect(calls(t.bin).some((line) => /^ssh .*'host' 'failure'/.test(line))).toBe(true);
  });

  it.each([
    [
      "is not approved",
      () => draft({ title: "Unapproved" }),
      "is not approved. Run ctrl approve todo-app",
    ],
    [
      "changed since approval",
      async () => {
        const id = await draft({ title: "Stale" });
        await approve(id);
        bd(["update", id, "--title", "Stale, renamed"]);
        return id;
      },
      "changed since it was approved",
    ],
    [
      "is blocked",
      async () => {
        const blocker = await draft({ title: "Blocker" });
        const id = await draft({ title: "Blocked", blockedBy: [blocker] });
        await approve(id);
        return id;
      },
      "is not ready; it is blocked by",
    ],
  ])("refuses an issue that %s", async (_, make, message) => {
    const id = await make();
    const result = await ctrl(["dispatch", "todo-app", id]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(message);
    expect(posted()).toHaveLength(0);
  });

  it("refuses to dispatch without the runner's GitHub token", async () => {
    const id = await draft({ title: "No token" });
    await approve(id);
    const result = await ctrl(["dispatch", "todo-app", id], { env: { NO_TOKEN: "1" } });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("lacks a value for GITHUB_TOKEN");
    expect(posted()).toHaveLength(0);
  });

  it("rejects an unknown host or agent", async () => {
    expect((await ctrl(["dispatch", "todo-app", "todo-1", "--host", "moon"])).stderr).toContain(
      "No Herdr machine named moon",
    );
    expect((await ctrl(["dispatch", "todo-app", "todo-1", "--builder", "pi"])).stderr).toContain(
      "--builder must be one of claude, codex",
    );
  });
});

describe("ctrl dispatch host checks", { timeout: 60_000 }, () => {
  const t = runnerFixture({ dispatch, host });
  const { approve, ctrl, draft, issue } = t;

  it("refuses a host with a Herdr of another minor version, listing every failure", async () => {
    const id = await draft({ title: "Wrong secrets" });
    await approve(id);
    const result = await ctrl(["dispatch", "todo-app", id], {
      env: { NO_SECRETS: "1", EMPTY_SECRET: "1", DOCKER_DOWN: "1" },
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("local is not ready to run a runner");
    expect(result.stderr).toContain("lacks a value for CLAUDE_CODE_OAUTH_TOKEN, CODEX_AUTH_JSON");
    expect(result.stderr).toContain("Docker isn't running on local");
    expect(issue(id).status).toBe("open");
    expect(calls(t.bin).filter((line) => line.includes("workspace create"))).toEqual([]);
  });

  it("refuses a host whose running Herdr server has another minor version", async () => {
    const id = await draft({ title: "Old server" });
    await approve(id);
    const result = await ctrl(["dispatch", "todo-app", id, "--host", "remote-host"], {
      env: { HERDR_HOST_VERSION: "0.4.9" },
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("server on remote-host runs 0.4.9");
    expect(issue(id).status).toBe("open");
    const patch = await ctrl(["host", "check", "remote-host"], {
      env: { HERDR_HOST_VERSION: "0.5.9" },
    });
    expect(patch.status, patch.stderr).toBe(0);
  });

  it("reports an unreachable host as an SSH failure with its fix, in JSON and for dispatch", async () => {
    const id = await draft({ title: "Unreachable" });
    await approve(id);
    const env = { FAKE_SSH_DOWN: "1" };
    const checked = await ctrl(["host", "check", "remote-host"], { env });
    expect(checked.status).toBe(1);
    expect(JSON.parse(checked.stdout).checks).toMatchObject([{ name: "ssh", ok: false }]);
    expect(checked.stderr).toContain("ssh -o BatchMode=yes remote-host");
    const dispatched = await ctrl(["dispatch", "todo-app", id, "--host", "remote-host"], { env });
    expect(dispatched.status).toBe(1);
    expect(dispatched.stderr).toContain("remote-host is not ready to run a runner");
    expect(dispatched.stderr).toContain("ssh -o BatchMode=yes remote-host");
    expect(issue(id).status).toBe("open");
  });

  it("reports a host that cannot be resolved as a failed check, in JSON", async () => {
    const result = await ctrl(["host", "check", "remote-host"], {
      env: { PATH: "/usr/bin:/bin" },
    });
    expect(result.status).toBe(1);
    expect(JSON.parse(result.stdout)).toMatchObject({
      host: "remote-host",
      ok: false,
      checks: [{ name: "host", ok: false }],
    });
  });

  it("prints ctrl host check as JSON and exits non-zero on a failure", async () => {
    const ready = await ctrl(["host", "check", "remote-host"]);
    expect(ready.status).toBe(0);
    expect(JSON.parse(ready.stdout)).toMatchObject({ host: "remote-host", ok: true });
    const failed = await ctrl(["host", "check"], { env: { NO_SECRETS: "1" } });
    expect(failed.status).toBe(1);
    expect(
      JSON.parse(failed.stdout).checks.find((c: { name: string }) => c.name === "secrets"),
    ).toMatchObject({ ok: false });
    expect(failed.stderr).toContain("ctrl secrets set");
  });
});
