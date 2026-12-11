import { spawn, spawnSync } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  statSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import { parseSpans, traceIdFor, type Span } from "@orchestrator/run-protocol";
import { close } from "../src/commands/close.ts";
import { dispatch } from "../src/commands/dispatch.ts";
import { run } from "../src/commands/run.ts";
import { trace } from "../src/commands/trace.ts";
import { runnerFixture } from "./runner-fixture.ts";
import {
  appendSpan,
  issueTelemetryDir,
  noteSecret,
  readTrace,
  recordFailure,
} from "../src/telemetry.ts";
import { CommandError } from "../src/process.ts";
import { formatTrace } from "../src/trace.ts";

describe("ctrl trace", { timeout: 60_000 }, () => {
  const t = runnerFixture({ close, dispatch, run, trace });
  // remote-host runs the ctrl of each run's runtime.
  beforeAll(() => ["todo-app-far", "todo-app-gone"].forEach((runId) => t.installRuntime(runId)));
  const lines = (id: string) =>
    readFileSync(join(issueTelemetryDir(t.env, "todo-app", id), "trace.jsonl"), "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
  const spans = (id: string) => lines(id).flatMap((line) => parseSpans(line));

  it("records draft, approve, dispatch, and close in one trace and prints it", async () => {
    const id = await t.draft({ title: "Record completion time" });
    await t.approve(id);
    const dispatched = await t.ctrl(["dispatch", "todo-app", id]);
    expect(dispatched.status, dispatched.stderr).toBe(0);
    t.bd(["update", id, "--set-metadata=run_id=todo-app-run", "--set-metadata=run_host=local"]);
    const closed = await t.ctrl(["close", "todo-app", id]);
    expect(closed.status, closed.stderr).toBe(0);

    // Every line is OTLP JSON TracesData.
    for (const line of lines(id)) {
      expect(Object.keys(line)).toEqual(["resourceSpans"]);
      const [resource] = line.resourceSpans;
      expect(resource.resource.attributes).toEqual([
        { key: "service.name", value: { stringValue: "orchestrator" } },
      ]);
      expect(resource.scopeSpans[0].scope).toEqual({ name: "orchestrator" });
      for (const raw of resource.scopeSpans[0].spans) {
        expect(raw.traceId).toMatch(/^[0-9a-f]{32}$/);
        expect(raw.spanId).toMatch(/^[0-9a-f]{16}$/);
        expect(raw).not.toHaveProperty("parentSpanId");
        expect(raw.kind).toBe(1);
        expect(raw.startTimeUnixNano).toMatch(/^\d+$/);
        expect(raw.endTimeUnixNano).toMatch(/^\d+$/);
        expect(raw.status).toEqual({ code: 1 });
      }
    }
    const written = spans(id);
    expect(written.map((s) => s.name)).toEqual(["draft", "approve", "dispatch", "close"]);
    expect(new Set(written.map((s) => s.traceId))).toEqual(new Set([traceIdFor("todo-app", id)]));
    expect(written[2].attributes).toMatchObject({
      "or.project": "todo-app",
      "or.issue.id": id,
      "or.run.id": String(dispatched.stdout.match(/todo-app-[^"]+/)),
    });
    expect(written[3].attributes["or.run.id"]).toBe("todo-app-run");

    const trace = await t.ctrl(["trace", "todo-app", id]);
    expect(trace.status, trace.stderr).toBe(0);
    const out = trace.stdout.trimEnd().split("\n");
    expect(out[0]).toBe(`${id} · Record completion time`);
    expect(out.slice(1).map((line) => line.slice(10).split(/\s{2,}/)[0])).toEqual([
      "draft",
      "approve",
      "dispatch",
      "close",
    ]);
    expect(out[1]).toMatch(/^\d\d:\d\d:\d\d {2}draft {25}\d+\.\ds$/);
    expect(out[3]).toMatch(/ run todo-app-/);
  });

  it("records an error span for a command that throws and still fails", async () => {
    const id = await t.draft({ title: "Never approved" });
    const result = await t.ctrl(["dispatch", "todo-app", id]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("is not approved");
    const failed = spans(id).at(-1)!;
    expect(failed).toMatchObject({ name: "dispatch" });
    expect(failed.error).toContain("is not approved");
    expect(failed.events?.[0]).toMatchObject({
      name: "exception",
      attributes: { "exception.message": failed.error },
    });
    const raw = lines(id).at(-1).resourceSpans[0].scopeSpans[0].spans[0];
    expect(raw.status.code).toBe(2);
    const trace = await t.ctrl(["trace", "todo-app", id]);
    expect(trace.stdout).toMatch(/dispatch .* ERROR .*is not approved/);
  });

  it("writes one approve span in each approved issue's own trace for an epic", async () => {
    const epic = await t.draft({ title: "Share lists", type: "epic" });
    const child = await t.draft({ title: "Membership API", parent: epic });
    const result = await t.ctrl(["approve", "todo-app", epic, "--yes"]);
    expect(result.status, result.stderr).toBe(0);
    for (const id of [epic, child]) {
      const [, approve] = spans(id);
      expect(approve).toMatchObject({ name: "approve", traceId: traceIdFor("todo-app", id) });
      expect(approve.attributes["or.issue.id"]).toBe(id);
    }
  });

  it("records the output tail of a failing command in the exception event", async () => {
    const result = await t.ctrl(["approve", "todo-app", "todo-98", "--yes"]);
    expect(result.status).toBe(1);
    const failed = spans("todo-98").at(-1)!;
    expect(failed).toMatchObject({ name: "approve" });
    expect(String(failed.events?.[0].attributes?.["or.output.tail"])).toContain("todo-98");
  });

  it("keeps trace files private and rejects IDs that leave the telemetry folder", async () => {
    const id = await t.draft({ title: "Private" });
    const file = join(issueTelemetryDir(t.env, "todo-app", id), "trace.jsonl");
    expect(statSync(file).mode & 0o077).toBe(0);
    expect(() => issueTelemetryDir(t.env, "todo-app", "../../x")).toThrow();
    const result = await t.ctrl(["trace", "todo-app", "../../x"]);
    expect(result.status).toBe(1);
    expect(existsSync(join(t.state, "orchestrator", "x"))).toBe(false);
  });

  it("redacts known secrets from the file, and reads a span appended after a torn line", async () => {
    const env = { ...t.env, GITHUB_TOKEN: "ghp_topsecret" };
    const base: Span = {
      traceId: traceIdFor("todo-app", "todo-40"),
      spanId: "00000000000000aa",
      name: "dispatch",
      startMs: 1_000,
      endMs: 2_000,
      attributes: { "or.project": "todo-app", "or.issue.id": "todo-40" },
      error: "push to https://ghp_topsecret@github.com failed",
    };
    appendSpan(env, "todo-app", "todo-40", base);
    const file = join(issueTelemetryDir(env, "todo-app", "todo-40"), "trace.jsonl");
    expect(readFileSync(file, "utf8")).not.toContain("ghp_topsecret");
    expect(readFileSync(file, "utf8")).toContain("[redacted:GITHUB_TOKEN]");
    appendFileSync(file, '{"resourceSpans":[{"resou');
    appendSpan(env, "todo-app", "todo-40", { ...base, spanId: "00000000000000bb", name: "close" });
    const trace = readTrace(env, "todo-app", "todo-40")!;
    expect(trace.spans.map((s) => s.name)).toEqual(["dispatch", "close"]);
    expect(trace.skipped).toBe(1);
    // A strict JSONL reader sees the torn record alone and every span whole.
    const physical = readFileSync(file, "utf8").trimEnd().split("\n");
    expect(physical).toHaveLength(3);
    expect(() => JSON.parse(physical[1])).toThrow();
    expect(JSON.parse(physical[2]).resourceSpans).toHaveLength(1);
  });

  it("redacts a token the process loaded after it started", async () => {
    noteSecret("GITHUB_TOKEN", "sops-token-123");
    appendSpan(t.env, "todo-app", "todo-41", {
      traceId: traceIdFor("todo-app", "todo-41"),
      spanId: "00000000000000aa",
      name: "dispatch",
      startMs: 1,
      endMs: 2,
      attributes: {},
      error: "fetch with sops-token-123 failed",
    });
    const text = readFileSync(
      join(issueTelemetryDir(t.env, "todo-app", "todo-41"), "trace.jsonl"),
      "utf8",
    );
    expect(text).not.toContain("sops-token-123");
    expect(text).toContain("[redacted:GITHUB_TOKEN]");
  });

  it("keeps the last 50 lines of a failing command's output", async () => {
    const output = Array.from({ length: 80 }, (_, i) => `line ${i + 1}`).join("\n");
    recordFailure(
      t.env,
      "todo-app",
      "todo-42",
      "dispatch",
      Date.now(),
      new CommandError("boom", output),
    );
    const tail = String(spans("todo-42")[0].events?.[0].attributes?.["or.output.tail"]).split("\n");
    expect(tail).toHaveLength(50);
    expect(tail[0]).toBe("line 31");
    expect(tail.at(-1)).toBe("line 80");
  });

  it("records a bad --host against the issue", async () => {
    const id = await t.draft({ title: "Wrong host" });
    await t.approve(id);
    const result = await t.ctrl(["dispatch", "todo-app", id, "--host", "nowhere"]);
    expect(result.status).toBe(1);
    const failed = spans(id).at(-1)!;
    expect(failed).toMatchObject({ name: "dispatch" });
    expect(failed.error).toContain("nowhere");
  });

  it("records a failed run answer against the run's issue", async () => {
    const id = await t.draft({ title: "Answer fails" });
    const prompt = { gate: 4, kind: "decision", answers: [{ verb: "abandon", effect: "ends it" }] };
    t.routes["GET /runs/todo-app-ans"] = [
      200,
      {
        runId: "todo-app-ans",
        project: "todo-app",
        issue: id,
        status: "awaiting_decision",
        events: [],
        prompt,
      },
    ];
    t.routes["POST /runs/todo-app-ans/answers"] = [500, { error: "runner broke" }];
    await t.runner.serve();
    const result = await t.ctrl(["run", "answer", "todo-app-ans", "abandon"]);
    expect(result.status).toBe(1);
    const failed = spans(id).at(-1)!;
    expect(failed).toMatchObject({ name: "run answer", error: "runner broke" });
    expect(failed.attributes["or.run.id"]).toBe("todo-app-ans");
  });

  it("leaves a failed run answer on another host to the host that ran it", async () => {
    const id = await t.draft({ title: "Remote answer fails" });
    const prompt = { gate: 4, kind: "decision", answers: [{ verb: "abandon", effect: "ends it" }] };
    t.bd([
      "update",
      id,
      "--set-metadata=run_id=todo-app-far",
      "--set-metadata=run_host=remote-host",
    ]);
    t.routes["GET /runs/todo-app-far"] = [
      200,
      {
        runId: "todo-app-far",
        project: "todo-app",
        issue: id,
        status: "awaiting_decision",
        events: [],
        prompt,
      },
    ];
    t.routes["POST /runs/todo-app-far/answers"] = [500, { error: "runner broke" }];
    await t.runner.serve();
    const result = await t.ctrl([
      "run",
      "answer",
      "todo-app-far",
      "abandon",
      "--host",
      "remote-host",
    ]);
    expect(result.status).toBe(1);
    // Recorded where it happened, in the run's folder, not here.
    expect(spans(id).filter((s) => s.name === "run answer")).toEqual([]);
    expect(readFileSync(join(t.runnerDir, "todo-app-far", "spans.jsonl"), "utf8")).toContain(
      "runner broke",
    );
  });

  it("leaves a remote failure to the host, whether or not the runner can be reached", async () => {
    const id = await t.draft({ title: "Runner gone" });
    t.bd([
      "update",
      id,
      "--set-metadata=run_id=todo-app-gone",
      "--set-metadata=run_host=remote-host",
    ]);
    const result = await t.ctrl([
      "run",
      "answer",
      "todo-app-gone",
      "abandon",
      "--host",
      "remote-host",
    ]);
    expect(result.status).toBe(1);
    expect(spans(id).filter((s) => s.name === "run answer")).toEqual([]);
  });

  it("fails an epic dispatch whose child cannot be looked up, with one error span for the epic", async () => {
    const epic = await t.draft({ title: "Epic with a broken child", type: "epic" });
    const child = await t.draft({ title: "Unreadable child", parent: epic });
    const other = await t.draft({ title: "Fine child", parent: epic });
    await t.approve(epic);
    const real = spawnSync("sh", ["-c", "command -v bd"], {
      env: t.env,
      encoding: "utf8",
    }).stdout.trim();
    const fake = join(t.bin, "bd");
    writeFileSync(
      fake,
      `#!/bin/bash\nif [ "$1" = show ] && [ "$2" = ${child} ]; then echo "bd exploded" >&2; exit 1; fi\nexec ${real} "$@"\n`,
      { mode: 0o755 },
    );
    try {
      const result = await t.ctrl(["dispatch", "todo-app", epic]);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("bd exploded");
      // Fatal, not a waiting child: the aggregate "no child can start" error is not what ends it.
      expect(result.stderr).not.toContain("No child of the epic");
      expect(other).toBeTruthy();
    } finally {
      rmSync(fake);
    }
    const failed = spans(epic).filter((span) => span.error !== undefined);
    expect(failed).toHaveLength(1);
    expect(failed[0]).toMatchObject({ name: "dispatch" });
    expect(failed[0].error).toContain("bd exploded");
    expect(spans(child).filter((span) => span.name === "dispatch")).toEqual([]);
  });

  it("redacts a SOPS-held token from an error span written by a command that never loaded it", async () => {
    // The fake sops answers every secret with test-github-token; bd's failure repeats it.
    const real = spawnSync("sh", ["-c", "command -v bd"], {
      env: t.env,
      encoding: "utf8",
    }).stdout.trim();
    const fake = join(t.bin, "bd");
    writeFileSync(
      fake,
      `#!/bin/bash\nif [ "$1" = show ]; then echo "denied: token test-github-token" >&2; exit 1; fi\nexec ${real} "$@"\n`,
      { mode: 0o755 },
    );
    try {
      const result = await t.ctrl(["approve", "todo-app", "todo-66", "--yes"]);
      expect(result.status).toBe(1);
    } finally {
      rmSync(fake);
    }
    const text = readFileSync(
      join(issueTelemetryDir(t.env, "todo-app", "todo-66"), "trace.jsonl"),
      "utf8",
    );
    expect(text).toContain("denied: token [redacted:GITHUB_TOKEN]");
    expect(text).not.toContain("test-github-token");
  });

  it("records a failure before the project's store opens, and for runs commands", async () => {
    const result = await t.ctrl(["approve", "nosuch", "todo-67", "--yes"]);
    expect(result.status).toBe(1);
    expect(
      readFileSync(
        join(t.state, "orchestrator", "telemetry", "nosuch", "todo-67", "trace.jsonl"),
        "utf8",
      ),
    ).toContain("Unknown project nosuch");
    const id = await t.draft({ title: "Agent tab fails" });
    t.bd(["update", id, "--set-metadata=run_id=todo-app-tabs", "--set-metadata=run_host=local"]);
    const tab = await t.ctrl(["run", "agent", "todo-app-tabs", "builder"]);
    expect(tab.status).toBe(1);
    expect(spans(id).at(-1)).toMatchObject({ name: "run agent" });
  });

  it("records a draft that fails after ctrl assigned its ID", async () => {
    const numbers = (
      JSON.parse(t.bd(["list", "--all", "--limit", "0", "--json"])) as { id: string }[]
    )
      .map(({ id }) => /^todo-(\d+)$/.exec(id)?.[1])
      .filter((n): n is string => n !== undefined)
      .map(Number);
    const assigned = `todo-${String(Math.max(0, ...numbers) + 1).padStart(2, "0")}`;
    const result = await t.ctrl(["draft", "-"], {
      input: JSON.stringify({
        title: "Blocked by nothing real",
        project: "todo-app",
        goal: "g",
        scope: "s",
        acceptanceCriteria: ["a"],
        blockedBy: ["todo-777"],
      }),
    });
    expect(result.status).toBe(1);
    const failed = spans(assigned).at(-1)!;
    expect(failed).toMatchObject({ name: "draft" });
    expect(failed.error).toBeTruthy();
  });

  it("prints spans in start order, nested, one row each", async () => {
    const span = (
      spanId: string,
      name: string,
      startMs: number,
      parentSpanId?: string,
      error?: string,
    ): Span => ({
      traceId: "0".repeat(32),
      spanId,
      ...(parentSpanId ? { parentSpanId } : {}),
      name,
      startMs,
      endMs: startMs + 1000,
      attributes: {},
      ...(error ? { error } : {}),
    });
    const out = formatTrace("todo-01", "Title", {
      skipped: 0,
      spans: [
        span("a", "run #1", 1_000),
        span("b", "prepare", 2_000, "a"),
        span("c", "approve", 1_500),
        span("d", "check 1", 3_000, "a", "exited 1\nsecond line"),
      ],
    }).split("\n");
    expect(out.slice(1).map((line) => line.slice(10, 40).trimEnd())).toEqual([
      "run #1",
      "approve",
      "  prepare",
      "  check 1",
    ]);
    expect(out).toHaveLength(5);
    expect(out[4]).toContain("ERROR exited 1 second line");
  });

  it("shows each automatic retry with its attempt, its delay, and how it ended", async () => {
    const retry = (spanId: string, attempt: number, delay: number, error?: string): Span => ({
      traceId: "0".repeat(32),
      spanId,
      parentSpanId: "p",
      name: "automatic retry",
      startMs: 1_000 * attempt,
      endMs: 1_000 * attempt + 500,
      attributes: { "or.retry.attempt": attempt, "or.retry.delay_s": delay },
      ...(error ? { error } : {}),
    });
    const out = formatTrace("todo-01", "Title", {
      skipped: 0,
      spans: [retry("r1", 1, 10, "github.com is unreachable"), retry("r2", 2, 20)],
    });
    expect(out).toContain("attempt 1 after 10 s · ERROR github.com is unreachable");
    expect(out).toContain("attempt 2 after 20 s · succeeded");
  });

  it("says when an issue has no telemetry", async () => {
    const result = await t.ctrl(["trace", "todo-app", "todo-99"]);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout.trim()).toBe("No telemetry for todo-99 yet.");
  });

  it("skips a half-written last line and says so", async () => {
    const id = await t.draft({ title: "Crashed mid-write" });
    appendFileSync(
      join(issueTelemetryDir(t.env, "todo-app", id), "trace.jsonl"),
      '{"resourceSpans":[{"resource":',
    );
    const result = await t.ctrl(["trace", "todo-app", id]);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("draft");
    expect(result.stdout.trimEnd().split("\n").at(-1)).toMatch(
      /Skipped 1 line .* not complete JSON/,
    );
  });
});

describe("telemetry appends", () => {
  it("leave only complete lines when commands write to one issue at once", async () => {
    const state = mkdtempSync(join(tmpdir(), "ctrl-telemetry-"));
    try {
      const env = { XDG_STATE_HOME: state };
      mkdirSync(issueTelemetryDir(env, "todo-app", "todo-01"), { recursive: true });
      appendFileSync(
        join(issueTelemetryDir(env, "todo-app", "todo-01"), "trace.jsonl"),
        '{"resourceSpans":[{"re',
      );
      const script = `
        import { appendSpan } from ${JSON.stringify(pathToFileURL(join(import.meta.dirname, "../src/telemetry.ts")).href)};
        const [n, big] = process.argv.slice(1);
        for (let i = 0; i < 20; i += 1) {
          appendSpan(process.env, "todo-app", "todo-01", {
            traceId: "0".repeat(32), spanId: "0".repeat(16), name: "w" + n, startMs: 1, endMs: 2,
            attributes: { text: "x".repeat(Number(big)) },
          });
        }`;
      const children = await Promise.all(
        Array.from(
          { length: 8 },
          (_, n) =>
            new Promise<{ status: number | null; stderr: string }>((resolve) => {
              const child = spawn(
                process.execPath,
                ["--input-type=module", "-e", script, String(n), String(n % 2 ? 200_000 : 300)],
                { env: { ...process.env, ...env } },
              );
              let stderr = "";
              child.stderr.on("data", (chunk) => (stderr += chunk));
              child.on("close", (status) => resolve({ status, stderr }));
            }),
        ),
      );
      children.forEach((child) => expect(child.status, child.stderr).toBe(0));
      const text = readFileSync(
        join(issueTelemetryDir(env, "todo-app", "todo-01"), "trace.jsonl"),
        "utf8",
      );
      // A writer that saw another's write unfinished may add an empty line; no line is torn
      // but the first.
      const all = text.split("\n").filter(Boolean);
      expect(all).toHaveLength(161);
      for (const line of all.slice(1)) expect(() => JSON.parse(line)).not.toThrow();
      expect(() => JSON.parse(all[0])).toThrow();
    } finally {
      rmSync(state, { recursive: true, force: true });
    }
  });
});
