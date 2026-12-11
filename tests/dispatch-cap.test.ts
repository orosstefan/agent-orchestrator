import { dispatch } from "../src/commands/dispatch.ts";
import { trace } from "../src/commands/trace.ts";
import { calls } from "./fakes.ts";
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { inOrder } from "./fixtures/project-store.ts";
import { runnerFixture } from "./runner-fixture.ts";

const reason = (running: number) => `the host is running ${running} runs (OR_MAX_RUNS)`;

// ctrl dispatch keeps at most OR_MAX_RUNS runs active on the host, and queues nothing.
describe("ctrl dispatch with the host's cap", { timeout: 60_000 }, () => {
  const t = runnerFixture({ dispatch, trace });
  const { approve, ctrl, draft, issue, posted } = t;
  const capped = { env: { OR_MAX_RUNS: "2" } };
  // The fixture's own run folder is not one of these tests' runs.
  beforeEach(() => rmSync(join(t.runnerDir, "todo-app-run"), { recursive: true, force: true }));

  it("refuses a single issue past the cap, naming the cap and the active runs", async () => {
    const [a, b, c] = await inOrder(["One", "Two", "Three"], (title) => draft({ title }));
    for (const id of [a, b, c]) await approve(id);
    for (const id of [a, b]) {
      const started = await ctrl(["dispatch", "todo-app", id], capped);
      expect(started.status, started.stderr).toBe(0);
    }
    const runs = posted().map((r) => (r.body as { runId: string }).runId);
    const refused = await ctrl(["dispatch", "todo-app", c], capped);
    expect(refused.status).toBe(1);
    expect(refused.stderr).toContain(reason(2));
    for (const runId of runs) expect(refused.stderr).toContain(runId);
    // Nothing was started, queued, or recorded as a run.
    expect(posted()).toHaveLength(2);
    expect(issue(c)).toMatchObject({ status: "open" });
    expect(issue(c).metadata?.run_id).toBeUndefined();

    // The reason is in the issue's trace.
    const trace = await ctrl(["trace", "todo-app", c]);
    expect(trace.stdout).toContain("dispatch");
    expect(trace.stdout).toContain(reason(2));
  });

  it("refuses an invalid cap", async () => {
    const id = await draft({ title: "Invalid cap" });
    await approve(id);
    const result = await ctrl(["dispatch", "todo-app", id], { env: { OR_MAX_RUNS: "0" } });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("OR_MAX_RUNS must be a positive integer, not 0.");
  });
});

describe("ctrl dispatch of an epic with the host's cap", { timeout: 60_000 }, () => {
  const t = runnerFixture({ dispatch, trace });
  const { approve, ctrl, draft, issue, posted } = t;
  beforeEach(() => rmSync(join(t.runnerDir, "todo-app-run"), { recursive: true, force: true }));

  it("starts children up to the cap and lists the rest as waiting with the reason", async () => {
    const epic = await draft({ title: "Many children", type: "epic" });
    const children = await inOrder(["A", "B", "C"], (title) => draft({ title, parent: epic }));
    await approve(epic);
    const result = await ctrl(["dispatch", "todo-app", epic], { env: { OR_MAX_RUNS: "2" } });
    expect(result.status, result.stderr).toBe(0);
    const output = JSON.parse(result.stdout);
    expect(output.runs).toHaveLength(2);
    expect(output.waiting).toHaveLength(1);
    expect(output.waiting[0]).toMatchObject({ reason: reason(2) });
    expect(posted()).toHaveLength(2);
    // Each workerd tab gets the cap that admitted its run, to size its sandbox.
    expect(calls(t.bin).filter((line) => line.includes("OR_MAX_RUNS=2 "))).toHaveLength(2);
    const waiting = children.find((id) => id === output.waiting[0].issue)!;
    expect(issue(waiting).status).toBe("open");

    // The held-back child's trace records why.
    const trace = await ctrl(["trace", "todo-app", waiting]);
    expect(trace.stdout).toContain(reason(2));
  });

  it("lists every child as waiting when the host is already full", async () => {
    const epic = await draft({ title: "Too late", type: "epic" });
    const late = await inOrder(["D", "E"], (title) => draft({ title, parent: epic }));
    await approve(epic);
    const result = await ctrl(["dispatch", "todo-app", epic], { env: { OR_MAX_RUNS: "2" } });
    expect(result.status, result.stderr).toBe(0);
    const output = JSON.parse(result.stdout);
    expect(output.runs).toEqual([]);
    expect(output.waiting.map((entry: { issue: string }) => entry.issue).sort()).toEqual(
      late.sort(),
    );
    for (const entry of output.waiting) expect(entry.reason).toBe(reason(2));
    expect(posted()).toHaveLength(0);
  });
});

describe("ctrl dispatch to another host with the cap", { timeout: 60_000 }, () => {
  const t = runnerFixture({ dispatch, trace });
  const { approve, ctrl, draft } = t;

  it("counts the run folders the host holds, whoever dispatched them", async () => {
    beforeRun(t.runnerDir);
    const id = await draft({ title: "On remote-host" });
    await approve(id);
    const result = await ctrl(["dispatch", "todo-app", id, "--host", "remote-host"], {
      env: { OR_MAX_RUNS: "2" },
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(reason(2));
    expect(result.stderr).toContain("other-machine-a, other-machine-b");
  });
});

// Two runs another machine dispatched, which this machine's Beads stores know nothing of.
const beforeRun = (runnerDir: string) => {
  rmSync(join(runnerDir, "todo-app-run"), { recursive: true, force: true });
  for (const name of ["other-machine-a", "other-machine-b"]) {
    mkdirSync(join(runnerDir, name), { recursive: true });
  }
};
