import { describe, expect, it } from "vitest";
import { parseSubmission } from "@orchestrator/run-protocol";

const submission = {
  runId: "todo-app-todo-3-1a2b3c4d",
  runNumber: 1,
  project: "todo-app",
  issue: "todo-3",
  title: "Show completion time",
  description: "## Goal\nSee when a task was finished.",
  acceptance: "- [ ] Completed tasks show their completion time.",
  ui: false,
  repo: "sample-owner/todo-app",
  baseBranch: "staging",
  baseCommit: "a".repeat(40),
  check: "pnpm check",
  builder: "claude",
  reviewer: "codex",
  resolver: "claude",
  repairs: 1,
  bundle: "QlVORExF",
};

describe("hidden: the job's note", () => {
  it("is trimmed, and left out when absent or blank", () => {
    expect(parseSubmission({ ...submission, note: "  Ship before Friday " }).job.note).toBe(
      "Ship before Friday",
    );
    expect("note" in parseSubmission(submission).job).toBe(false);
    expect("note" in parseSubmission({ ...submission, note: "   " }).job).toBe(false);
  });

  it("is refused when it is not a string or longer than 200 characters", () => {
    expect(() => parseSubmission({ ...submission, note: 5 })).toThrow();
    expect(() => parseSubmission({ ...submission, note: "x".repeat(201) })).toThrow();
    expect(parseSubmission({ ...submission, note: ` ${"x".repeat(200)} ` }).job.note).toHaveLength(
      200,
    );
  });
});
