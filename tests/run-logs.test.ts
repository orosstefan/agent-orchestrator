import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { close } from "../src/commands/close.ts";
import { logs } from "../src/commands/logs.ts";
import { runnerFixture } from "./runner-fixture.ts";
import { issueTelemetryDir } from "../src/telemetry.ts";
import { renderLogs, untar } from "../src/run-logs.ts";

const token = "ghp_sample_secret_value";

const made: string[] = [];

// A tar of a run's /workspace/logs/ as `or-sandbox logs` prints it, in base64.
const sandboxTar = (task = `ok ${token}\n`) => {
  const dir = mkdtempSync(join(tmpdir(), "or-logs-"));
  made.push(dir);
  mkdirSync(join(dir, "tasks"));
  mkdirSync(join(dir, "sessions"));
  writeFileSync(join(dir, "checks.log"), `── check ──\nusing ${token}\n`);
  writeFileSync(join(dir, "dev.log"), "listening\n");
  writeFileSync(join(dir, "tasks/check-1.log"), task);
  writeFileSync(join(dir, "sessions/build-1.claude.jsonl"), `{"login":"${token}"}\n`);
  return spawnSync("tar", ["-cf", "-", "-C", dir, "."]).stdout.toString("base64");
};

afterAll(() => made.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

describe("run logs", () => {
  it("reads the regular files of a tar, and nothing that leaves the folder", async () => {
    const dir = mkdtempSync(join(tmpdir(), "or-logs-"));
    made.push(dir);
    writeFileSync(join(dir, "a.log"), "a\n");
    symlinkOut(dir);
    const files = untar(spawnSync("tar", ["-cf", "-", "-C", dir, "."]).stdout);
    expect(files.map((file) => [file.path, file.data.toString()])).toEqual([["a.log", "a\n"]]);
  });

  it("prints one task's output alone, and names the tasks when it is not there", async () => {
    const logs = new Map([
      ["tasks/check-1.log", "ok\n"],
      ["checks.log", "x\n"],
    ]);
    expect(renderLogs(logs, "check-1")).toBe("ok\n");
    expect(() => renderLogs(logs, "nope")).toThrow("Tasks: check-1.");
    expect(renderLogs(logs)).toBe("==> checks.log <==\nx\n\n==> tasks/check-1.log <==\nok\n");
  });
});

const symlinkOut = (dir: string) => {
  spawnSync("ln", ["-s", "/etc/passwd", join(dir, "link")]);
};

describe("ctrl close and ctrl logs", { timeout: 90_000 }, () => {
  const t = runnerFixture({ close, logs });
  // remote-host runs the ctrl of the run's runtime; closing removes it with the run's folder.
  beforeEach(() => t.installRuntime("todo-app-run"));
  const { bd, ctrl, draft } = t;
  const logsRoute = "GET /runs/todo-app-run/logs";
  const folder = (id: string, n = 1) => join(issueTelemetryDir(t.env, "todo-app", id), `run-${n}`);

  const dispatchedRun = async (title: string, host: string) => {
    const id = await draft({ title });
    bd(["update", id, "--set-metadata=run_id=todo-app-run", `--set-metadata=run_host=${host}`]);
    return id;
  };
  const withLogs = async (work: () => Promise<void>) => {
    t.routes[logsRoute] = [200, { tar: sandboxTar() }];
    try {
      await work();
    } finally {
      delete t.routes[logsRoute];
    }
  };
  const workerdLog = () => {
    mkdirSync(join(t.runnerDir, "todo-app-run"), { recursive: true });
    writeFileSync(join(t.runnerDir, "todo-app-run/workerd.log"), `workerd started ${token}\n`);
  };

  for (const host of ["local", "remote-host"]) {
    it(`saves the logs of a run on ${host} in its run folder, without secret values`, async () => {
      const id = await dispatchedRun(`Logs from ${host}`, host);
      await withLogs(async () => {
        workerdLog();
        const result = await ctrl(["close", "todo-app", id], { env: { GITHUB_TOKEN: token } });
        expect(result.status, result.stderr).toBe(0);
      });
      const dir = folder(id);
      expect(readFileSync(join(dir, "workerd.log"), "utf8")).toBe(
        "workerd started [redacted:GITHUB_TOKEN]\n",
      );
      expect(readFileSync(join(dir, "checks.log"), "utf8")).toContain(
        "using [redacted:GITHUB_TOKEN]",
      );
      expect(readFileSync(join(dir, "dev.log"), "utf8")).toBe("listening\n");
      expect(readFileSync(join(dir, "tasks/check-1.log"), "utf8")).toBe(
        "ok [redacted:GITHUB_TOKEN]\n",
      );
      expect(readFileSync(join(dir, "sessions/build-1.claude.jsonl"), "utf8")).not.toContain(token);

      // The closed run's logs come from its folder.
      const task = await ctrl(["logs", "todo-app", id, "--task", "check-1"]);
      expect(task).toMatchObject({ status: 0, stdout: "ok [redacted:GITHUB_TOKEN]\n" });
      const all = await ctrl(["logs", "todo-app", id, "--run", "1"]);
      expect(all.stdout).toContain("==> workerd.log <==");
      expect(all.stdout).toContain("==> sessions/build-1.claude.jsonl <==");
      const follow = await ctrl(["logs", "todo-app", id, "--follow"]);
      expect(follow.status).toBe(1);
      expect(follow.stderr).toContain("is closed; --follow streams only a live run");
      expect((await ctrl(["logs", "todo-app", id, "--run", "7"])).stderr).toContain(
        "No logs for run 7",
      );
    });
  }

  it("closes a run whose logs cannot be fetched, with a warning", async () => {
    const id = await dispatchedRun("Logs gone", "local");
    const result = await ctrl(["close", "todo-app", id]);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stderr).toContain("could not save the logs of todo-app-run");
    expect(existsSync(folder(id))).toBe(false);
  });

  it("prints a live run's logs through its runner, and --follow streams them until it ends", async () => {
    const id = await dispatchedRun("Live logs", "local");
    bd(["update", id, "--status", "building"]);
    const view = t.routes["GET /runs/todo-app-run"];
    await withLogs(async () => {
      const task = await ctrl(["logs", "todo-app", id, "--task", "check-1"], {
        env: { GITHUB_TOKEN: token },
      });
      expect(task).toMatchObject({ status: 0, stdout: "ok [redacted:GITHUB_TOKEN]\n" });
      // The task's output grows between polls; the run ends after the third.
      let polls = 0;
      t.routes[logsRoute] = () => {
        polls += 1;
        return [200, { tar: sandboxTar(polls < 2 ? "one\n" : "one\ntwo\n") }];
      };
      t.routes["GET /runs/todo-app-run"] = () => [
        200,
        { status: polls >= 3 ? "closed" : "pr_open" },
      ];
      const followed = await ctrl(["logs", "todo-app", id, "--task", "check-1", "--follow"], {
        env: { CTRL_LOGS_POLL_MS: "20", GITHUB_TOKEN: token },
      });
      expect(followed.status, followed.stderr).toBe(0);
      expect(followed.stdout).toBe("one\ntwo\n");
    }).finally(() => (t.routes["GET /runs/todo-app-run"] = view));
  });
});
