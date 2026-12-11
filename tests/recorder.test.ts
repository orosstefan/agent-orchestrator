import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parseSpans, type Span } from "@orchestrator/run-protocol";
import { close } from "../src/commands/close.ts";
import { dispatch } from "../src/commands/dispatch.ts";
import { run as runCommand } from "../src/commands/run.ts";
import { issueCommands } from "../src/commands.ts";
import { CommandError, run, runAsync, runBuffer } from "../src/process.ts";
import { issueTelemetryDir } from "../src/telemetry.ts";
import { localRunnerFixture } from "./local-runner-fixture.ts";

const source = (name: string) => readFileSync(new URL(`../src/${name}`, import.meta.url), "utf8");

describe("the one recorder", () => {
  // That every command ctrl routes is on one of the two lists is checked with the routing, in
  // cli.test.ts, so a change to one command does not rerun this file.
  it("wraps every ctrl command that acts on an issue", async () => {
    // Each command on the issue list runs inside the recorder, by name, in its handler.
    for (const name of issueCommands) {
      const [first, second] = name.split(" ");
      const handler = source(`commands/${first}.ts`);
      const wrapped = second
        ? /acting\(\s*`run \$\{\w+\}`/.test(handler) && handler.includes(`"${second}"`)
        : new RegExp(`acting\\(\\s*"${name}"`).test(handler);
      expect(wrapped, name).toBe(true);
    }
    // Nothing else records an error span for a thrown error.
    for (const file of readdirSync(new URL("../src/commands/", import.meta.url))) {
      expect(source(`commands/${file}`)).not.toMatch(
        /recordFailure\([^)]*"(approve|dispatch|close)"/,
      );
    }
  });

  it("starts every subprocess through the one helper", async () => {
    const sources = readdirSync(new URL("../src/", import.meta.url)).filter((file) =>
      file.endsWith(".ts"),
    );
    const direct = sources.filter(
      (file) =>
        file !== "process.ts" && /^import (?!type)[^;]*"node:child_process"/m.test(source(file)),
    );
    expect(direct).toEqual([]);
  });
});

describe("the subprocess helper", () => {
  const many = "for i in $(seq 1 80); do echo line $i; done";

  it("carries the last 50 lines of output of a command that exits non-zero", async () => {
    let error: CommandError | undefined;
    try {
      run("bash", ["-c", `${many}; echo oops >&2; exit 3`]);
    } catch (thrown) {
      error = thrown as CommandError;
    }
    expect(error?.message).toContain("oops");
    const tail = error!.output.split("\n");
    expect(tail).toHaveLength(50);
    expect(tail.at(-1)).toBe("oops");
  });

  it("carries the output of a command that timed out, with no exit status", async () => {
    let error: CommandError | undefined;
    try {
      run("bash", ["-c", "echo started; sleep 60"], { timeout: 10_000 });
    } catch (thrown) {
      error = thrown as CommandError;
    }
    expect(error?.message).toContain("timed out");
    expect(error?.output).toContain("started");
  });

  it("carries the output of a command that overflowed the buffer", async () => {
    let error: CommandError | undefined;
    try {
      run("bash", ["-c", many], { maxBuffer: 100 });
    } catch (thrown) {
      error = thrown as CommandError;
    }
    expect(error?.message).toContain("more output");
    expect(error?.output).toMatch(/line \d+/);
  });

  it("carries the output of a command killed by a signal", async () => {
    let error: CommandError | undefined;
    try {
      run("bash", ["-c", "echo before; kill -9 $$"]);
    } catch (thrown) {
      error = thrown as CommandError;
    }
    expect(error?.message).toContain("SIGKILL");
    expect(error?.output).toContain("before");
  });

  it("does the same for a command that waits, and reads bytes", async () => {
    await expect(
      runAsync("bash", ["-c", "echo late; sleep 60"], { timeout: 10_000 }),
    ).rejects.toMatchObject({
      output: expect.stringContaining("late"),
    });
    await expect(runAsync("bash", ["-c", many], { maxBuffer: 100 })).rejects.toMatchObject({
      message: expect.stringContaining("more output"),
    });
    expect((await runAsync("bash", ["-c", "exit 4"], { allowFailure: true })).status).toBe(4);
    expect(runBuffer("printf", ["\\377\\000"]).stdout).toEqual(Buffer.from([0xff, 0]));
  });
});

describe("recorded errors", { timeout: 60_000 }, () => {
  const t = localRunnerFixture({ close, dispatch, run: runCommand });
  const spans = (id: string, project = "todo-app"): Span[] =>
    readFileSync(join(issueTelemetryDir(t.env, project, id), "trace.jsonl"), "utf8")
      .split("\n")
      .filter(Boolean)
      .flatMap((line) => parseSpans(JSON.parse(line)));
  const fakeBd = (script: string) => {
    const real = t.sh(".", "sh", ["-c", "command -v bd"]).trim();
    const path = join(t.bin, "bd");
    writeFileSync(path, `#!/bin/bash\n${script.replaceAll("REAL", real)}\n`, { mode: 0o755 });
    return () => rmSync(path);
  };

  it("records one error span named after the command, with the output tail", async () => {
    const id = await t.draft({ title: "Store dies" });
    const restore = fakeBd(
      'if [ "$1" = show ]; then for i in $(seq 1 80); do echo "line $i" >&2; done; exit 1; fi\nexec REAL "$@"',
    );
    try {
      const result = await t.ctrl(["approve", "todo-app", id, "--yes"]);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("ctrl: bd show failed");
    } finally {
      restore();
    }
    const errors = spans(id).filter((span) => span.error !== undefined);
    expect(errors).toHaveLength(1);
    expect(errors[0].name).toBe("approve");
    const tail = String(errors[0].events?.[0].attributes?.["or.output.tail"]).split("\n");
    expect(tail).toHaveLength(50);
    expect(tail.at(-1)).toBe("line 80");
  });

  it("records an issue known from the arguments when the store cannot be reached at all", async () => {
    const restore = fakeBd("echo 'no store here' >&2; exit 1");
    try {
      for (const args of [
        ["approve", "todo-app", "todo-91", "--yes"],
        ["dispatch", "todo-app", "todo-92"],
        ["close", "todo-app", "todo-93"],
      ]) {
        const result = await t.ctrl(args);
        expect(result.status).toBe(1);
        const [error, ...rest] = spans(args[2]);
        expect(rest).toEqual([]);
        expect(error).toMatchObject({ name: args[0] });
        expect(error.error).toContain("no store here");
      }
    } finally {
      restore();
    }
  });

  it("records a failed run command by the issue in the run's metadata, once", async () => {
    const id = await t.draft({ title: "Tab fails" });
    t.bd(["update", id, "--set-metadata=run_id=todo-app-once", "--set-metadata=run_host=local"]);
    const tab = await t.ctrl(["run", "agent", "todo-app-once", "builder"]);
    expect(tab.status).toBe(1);
    const errors = spans(id).filter((span) => span.error !== undefined);
    expect(errors.map((span) => span.name)).toEqual(["run agent"]);
    expect(errors[0].attributes["or.run.id"]).toBe("todo-app-once");
  });

  it("does not record an error before the issue is known", async () => {
    const result = await t.ctrl(["dispatch", "todo-app"]);
    expect(result.status).toBe(1);
    expect(existsSync(join(t.state, "orchestrator", "telemetry", "dispatch"))).toBe(false);
  });

  it("redacts a SOPS-held secret from a successful span", async () => {
    // The fake sops answers every secret with test-github-token.
    const id = await t.draft({ title: "Rotate test-github-token today" });
    const text = readFileSync(
      join(issueTelemetryDir(t.env, "todo-app", id), "trace.jsonl"),
      "utf8",
    );
    expect(text).toContain("Rotate [redacted:GITHUB_TOKEN] today");
    expect(text).not.toContain("test-github-token");
    expect(spans(id)[0].error).toBeUndefined();
  });
});
