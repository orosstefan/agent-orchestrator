import { describe, expect, it } from "vitest";
import { runWorkflow } from "./fake.ts";

const finding = (severity: string, summary: string, scenario = "It fails.") => ({
  severity,
  file: "src/app.ts",
  summary,
  scenario,
});

describe("hidden: a review's finding counts on its span", () => {
  it("records blocking and minor counts, a blocking finding without a scenario as minor", async () => {
    const run = await runWorkflow({
      verdicts: {
        "review-1": {
          verdict: "changes",
          findings: [
            finding("blocking", "The total is wrong."),
            finding("blocking", "No scenario given.", ""),
            finding("minor", "A name could be clearer."),
          ],
        },
      },
    });
    const first = run.spans.find((span) => span.name === "review 1")!;
    expect(first.attributes).toMatchObject({ "or.review.blocking": 1, "or.review.minor": 2 });
    const second = run.spans.find((span) => span.name === "review 2")!;
    expect(second.attributes).toMatchObject({ "or.review.blocking": 0, "or.review.minor": 0 });
  });
});
