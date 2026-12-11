import { readFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import {
  parseSpans,
  runSpanId,
  serializeSpans,
  traceIdFor,
  type Span,
} from "@orchestrator/run-protocol";
import { close } from "../src/commands/close.ts";
import { trace } from "../src/commands/trace.ts";
import { issueTelemetryDir } from "../src/telemetry.ts";
import { runnerFixture } from "./runner-fixture.ts";

// ctrl trace shows a live run through its runner, and ctrl close saves the run's spans.
describe("a run's spans in ctrl trace and ctrl close", { timeout: 60_000 }, () => {
  const t = runnerFixture({ close, trace });
  const runId = "todo-app-run";
  // remote-host runs the ctrl of the run's runtime; closing removes it with the run's folder.
  beforeEach(() => t.installRuntime(runId));

  // The spans of `run #<n>` with one operation, as the runner serves them.
  const runSpans = (id: string, number: number, startMs: number): Span[] => {
    const base = { traceId: traceIdFor("todo-app", id), attributes: { "or.issue.id": id } };
    return [
      {
        ...base,
        spanId: runSpanId(runId),
        name: `run #${number}`,
        startMs,
        endMs: startMs + 5000,
        attributes: { ...base.attributes, "or.run.id": runId },
      },
      {
        ...base,
        spanId: `${number}`.padStart(16, "a"),
        parentSpanId: runSpanId(runId),
        name: "prepare",
        startMs: startMs + 1000,
        endMs: startMs + 3000,
        attributes: { ...base.attributes, "or.operation": "prepare" },
      },
    ];
  };
  const serve = async (spans: Span[]) => {
    t.routes[`GET /runs/${runId}/spans`] = [200, JSON.parse(serializeSpans(spans))];
    await t.runner.serve();
  };
  const dispatched = async (title: string, host: string) => {
    const id = await t.draft({ title });
    t.bd(["update", id, `--set-metadata=run_id=${runId}`, `--set-metadata=run_host=${host}`]);
    return id;
  };
  const saved = (id: string) =>
    readFileSync(join(issueTelemetryDir(t.env, "todo-app", id), "trace.jsonl"), "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => parseSpans(JSON.parse(line)));

  for (const host of ["local", "remote-host"]) {
    it(`traces a live run on ${host} and saves its spans at close`, async () => {
      const id = await dispatched(`Run on ${host}`, host);
      await serve(runSpans(id, 1, Date.now() - 60_000));
      const live = await t.ctrl(["trace", "todo-app", id]);
      expect(live.status, live.stderr).toBe(0);
      expect(live.stdout).toMatch(/^\d\d:\d\d:\d\d {4}prepare /m);
      expect(live.stdout).toMatch(/run #1 /);

      const closed = await t.ctrl(["close", "todo-app", id]);
      expect(closed.status, closed.stderr).toBe(0);
      // One line of the run's spans, written here, where the Beads store is.
      const lines = saved(id);
      expect(lines.find((line) => line.length === 2)?.map((s) => s.name)).toEqual([
        "run #1",
        "prepare",
      ]);
      const after = await t.ctrl(["trace", "todo-app", id]);
      expect(after.stdout.match(/ prepare /g)).toHaveLength(1);
      expect(after.stdout).toContain("run #1");
    });
  }

  it("shows run #1 and run #2 of a redone issue in the same trace", async () => {
    const id = await dispatched("Redone", "local");
    await serve(runSpans(id, 1, Date.now() - 120_000));
    expect((await t.ctrl(["close", "todo-app", id, "--keep-open"])).status).toBe(0);
    t.bd(["update", id, `--set-metadata=run_id=${runId}`, "--set-metadata=run_host=local"]);
    await serve(runSpans(id, 2, Date.now() - 30_000));
    const out = (await t.ctrl(["trace", "todo-app", id])).stdout;
    expect(out).toMatch(/run #1 /);
    expect(out).toMatch(/run #2 /);
  });

  it("notes an unreachable runner and still prints the saved spans", async () => {
    const id = await dispatched("Runner down", "local");
    await serve(runSpans(id, 1, Date.now() - 60_000));
    expect((await t.ctrl(["close", "todo-app", id, "--keep-open"])).status).toBe(0);
    t.bd(["update", id, "--set-metadata=run_id=todo-app-gone", "--set-metadata=run_host=local"]);
    const out = await t.ctrl(["trace", "todo-app", id]);
    expect(out.status, out.stderr).toBe(0);
    expect(out.stdout).toContain("run #1");
    expect(out.stdout).toMatch(/Live run todo-app-gone on local not shown/);
  });

  it("closes a run whose spans cannot be fetched, with a warning", async () => {
    const id = await dispatched("No spans", "local");
    t.routes[`GET /runs/${runId}/spans`] = [500, { error: "boom" }];
    await t.runner.serve();
    const closed = await t.ctrl(["close", "todo-app", id]);
    expect(closed.status, closed.stderr).toBe(0);
    expect(closed.stderr).toContain(`could not save the spans of ${runId}: boom`);
    expect(t.issue(id).status).toBe("closed");
    delete t.routes[`GET /runs/${runId}/spans`];
  });
});
