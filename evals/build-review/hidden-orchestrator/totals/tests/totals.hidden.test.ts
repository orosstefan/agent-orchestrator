import type { Span } from "@orchestrator/run-protocol";
import { describe, expect, it } from "vitest";
import { formatTrace } from "../src/trace.ts";

let clock = 1_800_000_000_000;
const span = (
  name: string,
  spanId: string,
  parentSpanId?: string,
  attributes: Span["attributes"] = {},
): Span => {
  clock += 1000;
  return {
    traceId: "t",
    spanId,
    parentSpanId,
    name,
    startMs: clock,
    endMs: clock + 500,
    attributes,
  };
};
const tokens = (model: string, input: number, output: number) => ({
  "gen_ai.request.model": model,
  "gen_ai.usage.input_tokens": input,
  "gen_ai.usage.output_tokens": output,
});

const runOne = [
  span("dispatch", "d1"),
  span("run #1", "r1", undefined, { "or.run.number": 1 }),
  span("build 1", "b1", "r1", { "or.operation": "build" }),
  span("builder turn 1", "bt1", "b1", tokens("claude", 40_000, 3_000)),
  span("check 1", "c1", "r1", { "or.operation": "check" }),
  span("check aaaaaaa", "ct1", "c1"),
  span("review 1", "v1", "r1", { "or.operation": "review" }),
  span("review of aaaaaaa", "vt1", "v1", tokens("codex", 9_000, 1_200)),
  span("build 2", "b2", "r1", { "or.operation": "build" }),
  span("builder turn 2", "bt2", "b2", tokens("claude", 12_000, 1_000)),
  span("check 2", "c2", "r1", { "or.operation": "check" }),
  span("review 2", "v2", "r1", { "or.operation": "review" }),
  span("review of bbbbbbb", "vt2", "v2", tokens("codex", 5_000, 800)),
];
const runTwo = [
  span("run #2", "r2", undefined, { "or.run.number": 2 }),
  span("build 1", "b3", "r2", { "or.operation": "build" }),
  span("builder turn 1", "bt3", "b3", tokens("claude", 2_000, 400)),
  span("check 1", "c3", "r2", { "or.operation": "check" }),
  span("review 1", "v3", "r2", { "or.operation": "review" }),
  span("review of ccccccc", "vt3", "v3", tokens("claude", 1_000, 300)),
];

describe("hidden: totals in ctrl trace", () => {
  it("ends with one line per run, counting only that run's own work", () => {
    const text = formatTrace("EV-1", "A title", { spans: [...runOne, ...runTwo], skipped: 0 });
    const lines = text.split("\n");
    const at = lines.indexOf("Totals");
    expect(at).toBeGreaterThan(0);
    expect(lines[at - 1]).toBe("");
    expect(lines.slice(at + 1, at + 3)).toEqual([
      "run #1: 2 builder turns, 2 reviews, 2 checks · builder 52k in / 4k out · reviewer 14k in / 2k out",
      "run #2: 1 builder turn, 1 review, 1 check · builder 2k in / 400 out · reviewer 1k in / 300 out",
    ]);
  });

  it("prints no totals for a trace without a run", () => {
    const text = formatTrace("EV-1", "A title", {
      spans: [span("draft", "x1"), span("approve", "x2")],
      skipped: 0,
    });
    expect(text).not.toContain("Totals");
  });
});
