import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { close } from "../src/commands/close.ts";
import { calls } from "./fakes.ts";
import { runnerFixture } from "./runner-fixture.ts";

// ctrl close stops a run's runner, sandbox, and workspace, and closes or reopens its issue.
describe("ctrl close", { timeout: 60_000 }, () => {
  const t = runnerFixture({ close });
  const { approve, bd, ctrl, draft, issue } = t;

  it("closes the run, removes its egress sidecar, and closes its workspace", async () => {
    const id = await draft({ title: "Merged change" });
    bd(["update", id, "--set-metadata=run_id=todo-app-run", "--set-metadata=run_host=local"]);
    writeFileSync(join(t.bin, "workspaces.json"), JSON.stringify(["todo-app-run", "other"]));
    const result = await ctrl(["close", "todo-app", id]);
    expect(result.status, result.stderr).toBe(0);
    expect(t.runner.requests.map((r) => `${r.method} ${r.path}`)).toEqual([
      "GET /runs/todo-app-run",
      "GET /codex-login",
      "GET /runs/todo-app-run/logs",
      "POST /runs/todo-app-run/finish",
      "GET /runs/todo-app-run/spans",
    ]);
    // Codex refreshed its login during the run; the next run starts from it.
    expect(calls(t.bin)).toContainEqual(
      expect.stringMatching(/^sops set --value-stdin .*secrets\.enc\.env \["CODEX_AUTH_JSON"\]$/),
    );
    expect(readFileSync(join(t.bin, "sops.stdin"), "utf8")).toBe('"bmV3LWxvZ2lu"');
    expect(calls(t.bin)).toContain("docker rm -f workerd-runner-Run-abc-proxy");
    // The run's runner stops, and its sockets and state go.
    expect(existsSync(join(t.runnerDir, "todo-app-run"))).toBe(false);
    expect(calls(t.bin)).toContain("herdr workspace close w-todo-app-run");
    expect(calls(t.bin)).not.toContain("herdr workspace close w-other");
    expect(issue(id).status).toBe("closed");
    expect(JSON.parse(result.stdout)).toMatchObject({
      issue: id,
      runId: "todo-app-run",
      closed: true,
    });
  });

  it("with --keep-open, closes the run but reopens the issue for another dispatch", async () => {
    const id = await draft({ title: "Run to redo" });
    bd([
      "update",
      id,
      "--status",
      "building",
      "--set-metadata=run_id=todo-app-run",
      "--set-metadata=run_host=local",
      "--set-metadata=run_workspace=w9",
    ]);
    writeFileSync(
      join(t.bin, "workspaces.json"),
      JSON.stringify([{ workspace_id: "w9", label: "Renamed" }]),
    );
    const result = await ctrl(["close", "todo-app", id, "--keep-open"]);
    expect(result.status, result.stderr).toBe(0);
    expect(t.runner.requests.map((r) => `${r.method} ${r.path}`)).toContain(
      "POST /runs/todo-app-run/close",
    );
    expect(calls(t.bin)).toContain("herdr workspace close w9");
    expect(issue(id).status).toBe("open");
    expect(issue(id).metadata?.run_id).toBeUndefined();
    expect(issue(id).metadata?.run_workspace).toBeUndefined();
    expect(JSON.parse(result.stdout)).toMatchObject({ issue: id, closed: false });
  });

  it("closes a run with no runtime linked", async () => {
    const id = await draft({ title: "Older run" });
    bd(["update", id, "--set-metadata=run_id=todo-app-run", "--set-metadata=run_host=local"]);
    mkdirSync(join(t.runnerDir, "todo-app-run"), { recursive: true });
    const result = await ctrl(["close", "todo-app", id]);
    expect(result.status, result.stderr).toBe(0);
    expect(issue(id).status).toBe("closed");
  });

  it("says what became of the run's branch when finishing, and only then", async () => {
    t.routes["POST /runs/todo-app-run/finish"] = [
      200,
      { destroyed: true, branch: "Kept or/X on GitHub: it moved after the merge." },
    ];
    const merged = await draft({ title: "Merged, branch moved" });
    bd(["update", merged, "--set-metadata=run_id=todo-app-run", "--set-metadata=run_host=local"]);
    const finished = await ctrl(["close", "todo-app", merged]);
    expect(finished.status, finished.stderr).toBe(0);
    expect(finished.stderr).toContain("ctrl: Kept or/X on GitHub: it moved after the merge.");
    expect(issue(merged).status).toBe("closed");
  });

  for (const flag of ["--keep-open", "--force"]) {
    it(`${flag} never finishes the run, so its branch is left alone`, async () => {
      const id = await draft({ title: `Stopped ${flag}` });
      bd(["update", id, "--set-metadata=run_id=todo-app-run", "--set-metadata=run_host=local"]);
      const stopped = await ctrl(["close", "todo-app", id, flag]);
      expect(stopped.status, stopped.stderr).toBe(0);
      expect(stopped.stderr).not.toContain("GitHub");
      const paths = t.runner.requests.map((r) => `${r.method} ${r.path}`);
      expect(paths).toContain("POST /runs/todo-app-run/close");
      expect(paths).not.toContain("POST /runs/todo-app-run/finish");
    });
  }

  it("closes a run that ended reviewed without finishing it, and closes the issue", async () => {
    const view = t.routes["GET /runs/todo-app-run"];
    t.routes["GET /runs/todo-app-run"] = [
      200,
      { container: "workerd-runner-Run-abc", status: "reviewed" },
    ];
    try {
      const id = await draft({ title: "Reviewed, not published" });
      bd(["update", id, "--set-metadata=run_id=todo-app-run", "--set-metadata=run_host=local"]);
      const result = await ctrl(["close", "todo-app", id]);
      expect(result.status, result.stderr).toBe(0);
      const paths = t.runner.requests.map((r) => `${r.method} ${r.path}`);
      expect(paths).toContain("POST /runs/todo-app-run/close");
      expect(paths).not.toContain("POST /runs/todo-app-run/finish");
      expect(existsSync(join(t.runnerDir, "todo-app-run"))).toBe(false);
      expect(issue(id).status).toBe("closed");
    } finally {
      t.routes["GET /runs/todo-app-run"] = view;
    }
  });

  it("closes a run on another host through ctrl there", async () => {
    const id = await draft({ title: "Merged on remote-host" });
    bd(["update", id, "--set-metadata=run_id=todo-app-run", "--set-metadata=run_host=remote-host"]);
    writeFileSync(join(t.bin, "workspaces.json"), JSON.stringify(["todo-app-run"]));
    // remote-host runs the ctrl of the runtime the run linked there.
    t.installRuntime("todo-app-run");
    const result = await ctrl(["close", "todo-app", id]);
    expect(result.status, result.stderr).toBe(0);
    expect(t.runner.requests.map((r) => `${r.method} ${r.path}`)).toEqual([
      "GET /runs/todo-app-run",
      "GET /codex-login",
      "GET /runs/todo-app-run/logs",
      // host logs failed there (the fake has no logs), so it asked the runner whose issue it is.
      "GET /runs/todo-app-run?after=0",
      "POST /runs/todo-app-run/finish",
      "GET /runs/todo-app-run/spans",
    ]);
    const forwarded = calls(t.bin)
      .filter((line) => line.startsWith("ssh") && line.includes("/runtime/bin/ctrl"))
      .map((line) => line.split(`exec "$ctrl" "$@"' sh `)[1]);
    expect(forwarded).toEqual([
      "'host' 'spans' 'todo-app-run'",
      "'host' 'call' 'todo-app-run' 'GET' '/runs/todo-app-run'",
      "'host' 'call' 'todo-app-run' 'GET' '/codex-login'",
      "'secrets' 'set' 'CODEX_AUTH_JSON'",
      "'host' 'logs' 'todo-app-run'",
      "'host' 'workerd-log' 'todo-app-run'",
      "'host' 'call' 'todo-app-run' 'POST' '/runs/todo-app-run/finish'",
      "'host' 'call' 'todo-app-run' 'GET' '/runs/todo-app-run/spans'",
      "'host' 'spans' 'todo-app-run'",
      "'host' 'services' 'todo-app-run'",
      "'host' 'stop' 'todo-app-run' 'workerd-runner-Run-abc'",
    ]);
    // remote-host's ctrl saved the refreshed login, removed the sidecar, and stopped the run, its
    // runtime link with it.
    expect(calls(t.bin)).toContainEqual(expect.stringMatching(/^sops set .*CODEX_AUTH_JSON/));
    expect(calls(t.bin)).toContain("docker rm -f workerd-runner-Run-abc-proxy");
    expect(existsSync(join(t.runnerDir, "todo-app-run"))).toBe(false);
    expect(calls(t.bin)).toContain("herdr --machine remote-host workspace close w-todo-app-run");
    expect(issue(id).status).toBe("closed");
  });

  it("keeps the issue's run when cleanup fails, so the same close can run again", async () => {
    const id = await draft({ title: "Cleanup fails" });
    bd([
      "update",
      id,
      "--set-metadata=run_id=todo-app-stuck",
      "--set-metadata=run_host=local",
      "--set-metadata=run_workspace=w-stuck",
    ]);
    // A file where the run's folder is expected makes nothing removable; a read-only parent does.
    const folder = join(t.runnerDir, "todo-app-stuck");
    mkdirSync(join(folder, "inner"), { recursive: true });
    chmodSync(folder, 0o500);
    try {
      const failed = await ctrl(["close", "todo-app", id, "--keep-open"]);
      if (failed.status === 0) return; // running as root: nothing to make fail
      expect(failed.stderr).toContain("ctrl: ");
      expect(failed.stderr).toContain("run the same command again");
      expect(issue(id).metadata).toMatchObject({
        run_id: "todo-app-stuck",
        run_host: "local",
        run_workspace: "w-stuck",
      });
    } finally {
      chmodSync(folder, 0o700);
    }
    const again = await ctrl(["close", "todo-app", id, "--keep-open"]);
    expect(again.status, again.stderr).toBe(0);
    expect(existsSync(folder)).toBe(false);
    expect(issue(id).status).toBe("open");
  });

  it("cleans up after a run whose runner is not running", async () => {
    const id = await draft({ title: "Runner already gone" });
    bd(["update", id, "--set-metadata=run_id=todo-app-gone", "--set-metadata=run_host=local"]);
    mkdirSync(join(t.runnerDir, "todo-app-gone"));
    const result = await ctrl(["close", "todo-app", id, "--keep-open"]);
    expect(result.status, result.stderr).toBe(0);
    expect(existsSync(join(t.runnerDir, "todo-app-gone"))).toBe(false);
    expect(issue(id).status).toBe("open");
  });

  it("refuses to close a merged issue whose runner is down, unless forced", async () => {
    const id = await draft({ title: "Runner down after merge" });
    bd(["update", id, "--set-metadata=run_id=todo-app-down", "--set-metadata=run_host=local"]);
    mkdirSync(join(t.runnerDir, "todo-app-down"));
    const close = (...flags: string[]) => ctrl(["close", "todo-app", id, ...flags]);
    const refused = await close();
    expect(refused.status).toBe(1);
    expect(refused.stderr).toContain("close it with --force");
    expect(issue(id).status).not.toBe("closed");
    const forced = await close("--force");
    expect(forced.status, forced.stderr).toBe(0);
    expect(JSON.parse(forced.stdout)).toMatchObject({ issue: id, closed: true });
    expect(existsSync(join(t.runnerDir, "todo-app-down"))).toBe(false);
    expect(issue(id).status).toBe("closed");
  });

  it("closes an issue without a run, lists what became ready, and refuses a closed one", async () => {
    const alreadyReady = await draft({ title: "Already ready" });
    await approve(alreadyReady);
    const prerequisite = await draft({ title: "Prerequisite" });
    const dependent = await draft({ title: "Dependent", blockedBy: [prerequisite] });
    await approve(dependent);
    const result = await ctrl(["close", "todo-app", prerequisite]);
    expect(result.status, result.stderr).toBe(0);
    const output = JSON.parse(result.stdout);
    expect(output).toMatchObject({ issue: prerequisite, runId: null, closed: true });
    expect(output.ready).toEqual([dependent]);
    expect(t.runner.requests).toHaveLength(0);
    expect((await ctrl(["close", "todo-app", prerequisite])).stderr).toContain("is already closed");
  });
});
