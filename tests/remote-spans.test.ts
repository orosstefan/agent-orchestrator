import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parseSpans, type Span } from "@orchestrator/run-protocol";
import { close } from "../src/commands/close.ts";
import { run } from "../src/commands/run.ts";
import { trace } from "../src/commands/trace.ts";
import { issueTelemetryDir } from "../src/telemetry.ts";
import { fakeTool } from "./fakes.ts";
import { runnerFixture } from "./runner-fixture.ts";

// A run on another host: its errors are recorded on that host, and pulled into the issue's trace.
describe("errors of a run on another host", { timeout: 90_000 }, () => {
  const t = runnerFixture({ close, run, trace });
  const secret = "remote-only-token-value";

  const traceSpans = (id: string): Span[] => {
    try {
      return readFileSync(join(issueTelemetryDir(t.env, "todo-app", id), "trace.jsonl"), "utf8")
        .split("\n")
        .filter(Boolean)
        .flatMap((line) => parseSpans(JSON.parse(line)));
    } catch {
      return [];
    }
  };
  const errors = (id: string) => traceSpans(id).filter((span) => span.error !== undefined);
  const hostFile = (runId: string) => join(t.runnerDir, runId, "spans.jsonl");
  const hostSpans = (runId: string): Span[] =>
    readFileSync(hostFile(runId), "utf8")
      .split("\n")
      .filter(Boolean)
      .flatMap((line) => parseSpans(JSON.parse(line)));

  // Another host's ssh: ctrl runs there with a secret only that host knows, and the connection
  // can be cut once `ssh.down` exists.
  const installSsh = () => {
    const home = join(t.root, "remote");
    fakeTool(
      t.bin,
      "ssh",
      `if [ -e "${join(t.bin, "ssh.down")}" ] && [[ "$*" != *HOME* ]]; then echo "ssh: connect to host remote-host port 22: Connection refused" >&2; exit 255; fi
if [ -e "${join(t.bin, "spans.broken")}" ] && [[ "$*" == *"'host' 'spans'"* ]]; then echo "disk error" >&2; exit 1; fi
cmd="\${@: -1}"; CLAUDE_CODE_OAUTH_TOKEN=${secret} HOME=${home} exec bash -c "$cmd"`,
    );
  };
  const down = (isDown: boolean) => {
    const flag = join(t.bin, "ssh.down");
    if (isDown) writeFileSync(flag, "");
    else rmSync(flag, { force: true });
  };

  // A run on remote-host, dispatched from this machine, whose runner fails with `message`.
  const remoteRun = async (runId: string, title: string, message: string) => {
    installSsh();
    down(false);
    // remote-host runs the ctrl of the run's runtime.
    t.installRuntime(runId);
    const id = await t.draft({ title });
    t.bd(["update", id, "--set-metadata=run_id=" + runId, "--set-metadata=run_host=remote-host"]);
    t.routes[`GET /runs/${runId}`] = [500, { error: message }];
    await t.runner.serve();
    return id;
  };

  it("records a forwarded command's error on that host, redacted there, and pulls it once", async () => {
    const message = `disk on fire with ${secret}`;
    const id = await remoteRun("todo-app-rtab", "Forwarded answer fails", message);
    const answer = await t.ctrl(
      ["run", "answer", "todo-app-rtab", "approve", "--host", "remote-host"],
      {
        env: { CLAUDE_CODE_OAUTH_TOKEN: "" },
      },
    );
    expect(answer.status).toBe(1);
    // On the host: in the run's folder, redacted there; nothing in this machine's trace.
    const recorded = hostSpans("todo-app-rtab");
    expect(recorded).toHaveLength(1);
    expect(recorded[0].error).toContain("disk on fire with [redacted:CLAUDE_CODE_OAUTH_TOKEN]");
    expect(readFileSync(hostFile("todo-app-rtab"), "utf8")).not.toContain(secret);
    expect(errors(id)).toEqual([]);
    // ctrl trace pulls it, with its message, and pulling again adds nothing.
    const first = await t.ctrl(["trace", "todo-app", id]);
    expect(first.status, first.stderr).toBe(0);
    expect(first.stdout).toContain("ERROR");
    expect(first.stdout).toContain("disk on fire with [redacted:CLAUDE_CODE_OAUTH_TOKEN]");
    expect(errors(id)).toHaveLength(1);
    expect(errors(id)[0].attributes["or.run.id"]).toBe("todo-app-rtab");
    await t.ctrl(["trace", "todo-app", id]);
    expect(errors(id)).toHaveLength(1);
    const text = readFileSync(
      join(issueTelemetryDir(t.env, "todo-app", id), "trace.jsonl"),
      "utf8",
    );
    expect(text).not.toContain(secret);
  });

  it("keeps a forwarded command's real message, and records it once, on the host", async () => {
    const id = await remoteRun("todo-app-fwd", "Forwarded answer fails", "runner exploded");
    const answer = await t.ctrl([
      "run",
      "answer",
      "todo-app-fwd",
      "approve",
      "--host",
      "remote-host",
    ]);
    expect(answer.status).toBe(1);
    // This machine records nothing of the remote error until it pulls.
    expect(errors(id)).toEqual([]);
    expect(hostSpans("todo-app-fwd").map((span) => span.name)).toEqual(["run answer"]);
    await t.ctrl(["trace", "todo-app", id]);
    const pulled = errors(id);
    expect(pulled).toHaveLength(1);
    expect(pulled[0].error).toContain("runner exploded");
  });

  it("records an unreachable host as one ssh failure with ssh's output", async () => {
    const id = await remoteRun("todo-app-cut", "Host unreachable", "unused");
    down(true);
    const answer = await t.ctrl([
      "run",
      "answer",
      "todo-app-cut",
      "approve",
      "--host",
      "remote-host",
    ]);
    expect(answer.status).toBe(255);
    const recorded = errors(id);
    expect(recorded).toHaveLength(1);
    expect(recorded[0].name).toBe("run answer");
    expect(recorded[0].error).toContain("Could not reach remote-host over SSH");
    expect(JSON.stringify(recorded[0].events)).toContain("Connection refused");
  });

  it("closes: stops when the host is unreachable, then --force leaves the folder, and trace pulls it", async () => {
    const id = await remoteRun("todo-app-closing", "Close with host down", "tab broke");
    await t.ctrl(["run", "answer", "todo-app-closing", "approve", "--host", "remote-host"]);
    expect(hostSpans("todo-app-closing")).toHaveLength(1);
    down(true);
    const plain = await t.ctrl(["close", "todo-app", id]);
    // The warning names the telemetry; the close itself stops because the merge cannot be verified.
    expect(plain.status).toBe(1);
    expect(plain.stderr).toContain(
      "Cannot reach remote-host to collect the run's telemetry; retry when it is back.",
    );
    expect(plain.stderr).toContain("close it with --force");
    expect(t.issue(id).status).not.toBe("closed");
    expect(existsSync(hostFile("todo-app-closing"))).toBe(true);
    // Forced: the issue closes, the folder stays, and the trace says it was not collected.
    const forced = await t.ctrl(["close", "todo-app", id, "--force"]);
    expect(forced.status, forced.stderr).toBe(0);
    expect(t.issue(id).status).toBe("closed");
    expect(existsSync(hostFile("todo-app-closing"))).toBe(true);
    expect(traceSpans(id).map((span) => span.name)).toContain("remote telemetry not collected");
    expect(errors(id).filter((span) => span.error === "tab broke")).toEqual([]);
    // The host answers again: the next trace pulls it, once.
    down(false);
    for (let i = 0; i < 2; i += 1) {
      const trace = await t.ctrl(["trace", "todo-app", id]);
      expect(trace.status, trace.stderr).toBe(0);
    }
    expect(errors(id).filter((span) => String(span.error).includes("tab broke"))).toHaveLength(1);
    expect(
      traceSpans(id).filter((span) => span.name === "remote telemetry collected"),
    ).toHaveLength(1);
  });

  it("fails the close when the folder's spans cannot be pulled, leaving the folder and the issue's run", async () => {
    const id = await remoteRun("todo-app-nopull", "Spans cannot be pulled", "tab broke");
    await t.ctrl(["run", "answer", "todo-app-nopull", "approve", "--host", "remote-host"]);
    t.routes["GET /runs/todo-app-nopull"] = [200, { container: "workerd-runner-Run-abc" }];
    t.routes["POST /runs/todo-app-nopull/finish"] = [200, { destroyed: true }];
    t.routes["GET /codex-login"] = [200, { changed: false }];
    await t.runner.serve();
    writeFileSync(join(t.bin, "spans.broken"), "");
    const closed = await t.ctrl(["close", "todo-app", id]);
    rmSync(join(t.bin, "spans.broken"), { force: true });
    expect(closed.status).toBe(1);
    expect(closed.stderr).toContain("run the same command again");
    expect(t.issue(id).status).not.toBe("closed");
    expect(t.issue(id).metadata).toMatchObject({ run_id: "todo-app-nopull" });
    expect(existsSync(hostFile("todo-app-nopull"))).toBe(true);
    expect(traceSpans(id).map((span) => span.name)).toContain("remote telemetry not collected");
  });

  it("pulls before removing the folder on a plain close", async () => {
    const id = await remoteRun("todo-app-plain", "Plain close pulls", "tab broke early");
    await t.ctrl(["run", "answer", "todo-app-plain", "approve", "--host", "remote-host"]);
    t.routes["GET /runs/todo-app-plain"] = [200, { container: "workerd-runner-Run-abc" }];
    t.routes["POST /runs/todo-app-plain/finish"] = [200, { destroyed: true }];
    t.routes["GET /codex-login"] = [200, { changed: false }];
    await t.runner.serve();
    const closed = await t.ctrl(["close", "todo-app", id]);
    expect(closed.status, closed.stderr).toBe(0);
    expect(
      errors(id).filter((span) => String(span.error).includes("tab broke early")),
    ).toHaveLength(1);
    expect(existsSync(hostFile("todo-app-plain"))).toBe(false);
  });
});
