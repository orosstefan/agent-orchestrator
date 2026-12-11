import { describe, expect, it } from "vitest";
import type { Job } from "@orchestrator/run-protocol";
import { pullRequestBody } from "../src/prompts.ts";

const job = {
  runId: "todo-app-todo-3-1a2b3c4d",
  issue: "todo-3",
  title: "Show completion time",
  acceptance: "- [ ] Completed tasks show their completion time.",
  builder: "claude",
  reviewer: "codex",
} as Job;

describe("hidden: the note in the PR body", () => {
  it("follows the acceptance criteria when the job has one", () => {
    const body = pullRequestBody({ ...job, note: "Ship before Friday" } as Job, ["Check passed"]);
    expect(body).toContain("## Note\n\nShip before Friday");
    expect(body.indexOf("## Note")).toBeGreaterThan(body.indexOf("## Acceptance criteria"));
  });

  it("is left out without a note", () => {
    expect(pullRequestBody(job, ["Check passed"])).not.toContain("## Note");
  });
});
