// A workerd restart in the middle of a turn: the reattached container has no internet, so the
// run stops with a clear message instead of hanging or retrying.
import { afterAll, beforeAll, expect, it } from "vitest";
import { runIdFor } from "@orchestrator/run-protocol";
import {
  buildTestImage,
  client,
  fixture,
  removeContainers,
  startRunner,
  type Runner,
} from "./harness.ts";

let runner: Runner;
const containers: string[] = [];

beforeAll(async () => {
  buildTestImage();
  runner = await startRunner("restart");
}, 300_000);

afterAll(async () => {
  await runner?.stop();
  if (!process.env.KEEP_CONTAINERS) removeContainers(containers);
});

it("stops a run whose sandbox started before workerd restarted", async () => {
  const api = client(runner);
  const base = fixture({ ".fake/builder.sh": "sleep 20; echo late > feature.txt" }, runner);
  const runId = runIdFor(`rs${Date.now().toString(36)}`, "t-1", "0123456789abcdef");
  expect(
    await api.submit({
      runId,
      runNumber: 1,
      project: "restart",
      issue: "t-1",
      title: "Restart",
      repo: base.repo,
      baseBranch: "staging",
      baseCommit: base.baseCommit,
      check: "true",
      git: { name: "Ada Dev", email: "ada@example.test" },
      builder: "claude",
      reviewer: "codex",
      resolver: "claude",
      pack: base.pack,
    }),
  ).toMatchObject({ status: 201 });
  containers.push((await api.view(runId)).container);
  // Restart while the builder's 20 s turn runs.
  await expect
    .poll(async () => (await api.view(runId)).events.map((e) => e.message), { timeout: 60_000 })
    .toContain("Builder turn 1 (claude), in the builder tab");
  await new Promise((resolve) => setTimeout(resolve, 3000));

  await runner.restart();
  // Retrying cannot give the container its internet back, so the run fails instead of pausing.
  const { event } = await api.waitFor(runId, ["failed"], 0, 60_000);
  expect(event.message).toContain(
    "workerd restarted since this sandbox started, so its container has no internet.",
  );

  // The restart replayed the Workflow: every span was written once, and the failed run is an
  // error span with its message.
  const spans = await api.spans(runId);
  expect(new Set(spans.map((span) => span.spanId)).size).toBe(spans.length);
  const names = spans.map((span) => `${span.parentSpanId ?? ""}/${span.name}`);
  expect(new Set(names).size).toBe(names.length);
  expect(spans.filter((span) => span.name === "run #1")).toHaveLength(1);
  const failedRun = spans.find((span) => span.name === "run #1")!;
  expect(failedRun.error).toContain("workerd restarted since this sandbox started");
  expect(failedRun.events?.[0]).toMatchObject({ name: "exception" });
  expect(spans.find((span) => span.name === "build 1")?.error).toContain("workerd restarted");
}, 180_000);
