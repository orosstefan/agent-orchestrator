import { describe, expect, it } from "vitest";
import { formatTrace } from "../src/trace.ts";

describe("hidden: a review's finding counts in ctrl trace", () => {
  it("shows them on the review's line", () => {
    const start = 1_800_000_000_000;
    const text = formatTrace("EV-1", "A title", {
      spans: [
        {
          traceId: "t",
          spanId: "r1",
          name: "run #1",
          startMs: start,
          endMs: start + 9000,
          attributes: {},
        },
        {
          traceId: "t",
          spanId: "v1",
          parentSpanId: "r1",
          name: "review 1",
          startMs: start + 1000,
          endMs: start + 2000,
          attributes: { "or.operation": "review", "or.review.blocking": 2, "or.review.minor": 1 },
        },
      ],
      skipped: 0,
    });
    const line = text.split("\n").find((row) => row.includes("review 1"))!;
    expect(line).toContain("2 blocking, 1 minor");
  });
});
