import { describe, expect, it } from "vitest";
import type { Job } from "@orchestrator/run-protocol";
import {
  builderPrompt,
  parseVerdict,
  pullRequestBody,
  redact,
  reviewerPrompt,
  reviewRepairPrompt,
} from "../src/prompts.ts";

const job = {
  runId: "todo-app-todo-3-1a2b3c4d",
  runNumber: 1,
  issue: "todo-3",
  title: "Show completion time",
  description: "## Goal\nSee when a task was finished.",
  acceptance: "- [ ] Completed tasks show their completion time.",
  check: "pnpm check",
  baseCommit: "b".repeat(40),
} as Job;

describe("prompts", () => {
  it("gives the builder the brief, the check, and the commit rule", () => {
    const prompt = builderPrompt(job);
    expect(prompt).toContain("Issue todo-3: Show completion time");
    expect(prompt).toContain("- [ ] Completed tasks show their completion time.");
    expect(prompt).toContain("`pnpm check`");
    expect(prompt).toContain(
      "It is the check in this sandbox, also where the repository's guidance names another command.",
    );
    expect(prompt).toContain("Never commit, merge, rebase, or push");
    expect(prompt).toContain("resolves conflicts with staging");
  });

  it("tells the builder to wait for checks and tests it starts", () => {
    expect(builderPrompt(job)).toContain(
      "Wait for any check or test you start to finish, and read its result, before you end your turn.",
    );
  });

  it("gives the builder and reviewer a child's epic after the issue", () => {
    const child = {
      ...job,
      epic: {
        issue: "todo-1",
        title: "Task history",
        description: "## Scope\nTimes are stored as ISO 8601 in UTC.",
        acceptance: "- [ ] Every change has a time.",
      },
    };
    for (const prompt of [builderPrompt(child), reviewerPrompt(child, "c".repeat(40))]) {
      expect(prompt).toContain("This issue is part of the epic todo-1: Task history.");
      expect(prompt).toContain("Times are stored as ISO 8601 in UTC.");
      expect(prompt).toContain("- [ ] Every change has a time.");
      expect(prompt.indexOf("Issue todo-3")).toBeLessThan(prompt.indexOf("epic todo-1"));
    }
    expect(builderPrompt(job)).not.toContain("part of the epic");
  });

  it("points the reviewer at the diff and the verdict file", () => {
    const prompt = reviewerPrompt(job, "c".repeat(40));
    expect(prompt).toContain(`git diff ${"b".repeat(40)} ${"c".repeat(40)}`);
    expect(prompt).toContain("Write your verdict as JSON to the verdict file named at the end");
  });

  it("opens the PR with its criteria ticked and the run's steps in order", () => {
    const body = pullRequestBody(
      { ...job, acceptance: "- [ ] Shows the time.\n  - [ ] In the list.\nNotes stay." },
      ["Builder turn 1 (claude)", "Check passed", "Review 1 (claude): passed"],
    );
    expect(body).toContain("- [x] Shows the time.\n  - [x] In the list.\nNotes stay.");
    expect(body).toContain(
      "## Steps\n\n<!-- or:steps:start -->\n1. Builder turn 1 (claude)\n2. Check passed\n3. Review 1 (claude): passed\n<!-- or:steps:end -->",
    );
  });
});

describe("parseVerdict", () => {
  it("passes a pass verdict with only minor findings", () => {
    const verdict = parseVerdict(
      JSON.stringify({
        verdict: "pass",
        findings: [{ severity: "minor", file: "a.ts", summary: "Name could be clearer." }],
      }),
    );
    expect(verdict.pass).toBe(true);
  });

  it("fails a pass verdict that lists a blocking finding", () => {
    const verdict = parseVerdict(
      JSON.stringify({
        verdict: "pass",
        findings: [{ severity: "blocking", summary: "Bug.", scenario: "Input x gives y." }],
      }),
    );
    expect(verdict).toEqual({
      pass: false,
      findings: [{ severity: "blocking", file: "", summary: "Bug.", scenario: "Input x gives y." }],
    });
  });

  it("treats a blocking finding without a scenario as minor", () => {
    for (const scenario of [undefined, "", "  "]) {
      const verdict = parseVerdict(
        JSON.stringify({
          verdict: "changes",
          findings: [{ severity: "blocking", summary: "Bug.", scenario }],
        }),
      );
      expect(verdict.pass).toBe(true);
      expect(verdict.findings[0].severity).toBe("minor");
    }
  });

  it("passes a changes verdict with only minor findings", () => {
    const verdict = parseVerdict(
      JSON.stringify({ verdict: "changes", findings: [{ severity: "minor", summary: "Fix x." }] }),
    );
    expect(verdict.pass).toBe(true);
    expect(verdict.findings).toEqual([
      { severity: "minor", file: "", summary: "Fix x.", scenario: "" },
    ]);
  });

  it("passes a changes verdict without findings", () => {
    expect(parseVerdict('{"verdict":"changes"}')).toEqual({ pass: true, findings: [] });
  });

  it("rejects text that is not a verdict", () => {
    expect(() => parseVerdict("looks good")).toThrow("not JSON");
    expect(() => parseVerdict('{"verdict":"ok"}')).toThrow('must be "pass" or "changes"');
  });

  it("lists the person's requests in order for the reviewer, as amending the issue", () => {
    const prompt = reviewerPrompt(job, "c".repeat(40), undefined, [
      { at: "2026-12-03T16:00:00Z", text: "Make it blue" },
      { at: "2026-12-03T16:05:00Z", text: "Why blue?" },
    ]);
    expect(prompt).toContain("These requests amend the issue");
    expect(prompt).toContain("never a scope finding");
    expect(prompt).toContain("not done is a blocking finding");
    expect(prompt.indexOf("Make it blue")).toBeLessThan(prompt.indexOf("Why blue?"));
    expect(prompt.indexOf("Issue todo-3")).toBeLessThan(prompt.indexOf("Make it blue"));
  });

  it("gives the same reviewer prompt when there are no requests", () => {
    expect(reviewerPrompt(job, "c".repeat(40), undefined, [])).toBe(
      reviewerPrompt(job, "c".repeat(40)),
    );
    expect(reviewerPrompt(job, "c".repeat(40))).not.toContain("amend the issue");
  });

  it("lists requests in the PR body with secrets redacted, and no section without them", () => {
    const body = pullRequestBody(
      job,
      ["Check passed"],
      [{ at: "2026-12-03T16:00:00Z", text: "Use token ghp_secret123 here" }],
      { GITHUB_TOKEN: "ghp_secret123", OTHER: undefined }, // gitleaks:allow (a fake token)
    );
    expect(body).toContain(
      "## Asked for during the run\n\n- 2026-12-03T16:00:00Z: Use token [redacted:GITHUB_TOKEN] here",
    );
    expect(body).not.toContain("ghp_secret123");
    expect(pullRequestBody(job, ["Check passed"])).not.toContain("Asked for during the run");
  });
});

describe("review calibration prompts", () => {
  const commit = "c".repeat(40);
  const earlier = [
    {
      severity: "blocking" as const,
      file: "a.ts",
      summary: "Crash.",
      scenario: "Empty input throws.",
    },
    { severity: "minor" as const, file: "b.ts", summary: "Naming.", scenario: "" },
  ];

  it("defines blocking and asks for a scenario in the first review", () => {
    const prompt = reviewerPrompt(job, commit);
    expect(prompt).toContain('A finding is "blocking" only when it is one of');
    expect(prompt).toContain("Go through each acceptance criterion");
    expect(prompt).toContain("the change breaks something that worked before");
    expect(prompt).toContain("Edge cases, hardening, races, unusual inputs or configuration");
    expect(prompt).toContain("dependency and version choices");
    expect(prompt).toContain("List at most 3 minor notes");
    expect(prompt).not.toContain("a bug in code this change added or modified");
    expect(prompt).toContain("failure scenario");
    expect(prompt).not.toContain("minor ones included");
    expect(prompt).not.toContain("re-review");
  });

  it("limits blocking in a re-review to the earlier blocking findings and the new diff", () => {
    const prompt = reviewerPrompt(job, commit, { commit: "d".repeat(40), findings: earlier });
    expect(prompt).toContain(`git diff ${"d".repeat(40)} ${commit}`);
    expect(prompt).toContain("a criterion that now fails");
    expect(prompt).not.toContain("regression");
    expect(prompt).toContain("Crash.");
    expect(prompt).not.toContain("Naming.");
  });

  it("sends only blocking findings to the builder", () => {
    const prompt = reviewRepairPrompt(earlier);
    expect(prompt).toContain("Crash.");
    expect(prompt).toContain("Empty input throws.");
    expect(prompt).not.toContain("Naming.");
  });

  it("lists the latest review's minor findings in the PR body", () => {
    const body = pullRequestBody(job, ["Check passed"], [], {}, [earlier[1]]);
    expect(body).toContain(
      "## Minor findings from the review\n\nNot fixed in this run.\n\n- b.ts: Naming.",
    );
    expect(pullRequestBody(job, ["Check passed"])).not.toContain("Minor findings");
  });

  it("wraps the minor findings in markers, empty when there are none", () => {
    const withMinor = pullRequestBody(job, ["Check passed"], [], {}, [earlier[1]]);
    expect(withMinor).toMatch(
      /<!-- or:minor-findings:start -->\n## Minor findings[\s\S]*<!-- or:minor-findings:end -->$/,
    );
    expect(pullRequestBody(job, ["Check passed"])).toMatch(
      /<!-- or:minor-findings:start -->\n<!-- or:minor-findings:end -->$/,
    );
  });

  it("redacts each token inside a Codex login, not only the whole login", () => {
    const login = Buffer.from(
      JSON.stringify({
        OPENAI_API_KEY: "sk-secret-key",
        tokens: { access_token: "acc-123", refresh_token: "ref-456", id_token: "id-789" },
      }),
    ).toString("base64");
    const text = "acc-123 ref-456 id-789 sk-secret-key";
    const redacted = redact(text, { CODEX_AUTH_JSON: login });
    for (const token of ["acc-123", "ref-456", "id-789", "sk-secret-key"]) {
      expect(redacted).not.toContain(token);
    }
    const body = pullRequestBody(job, [], [], { CODEX_AUTH_JSON: login }, [
      { severity: "minor", file: "ref-456", summary: "Leaked acc-123.", scenario: "" },
    ]);
    expect(body).not.toContain("acc-123");
    expect(body).not.toContain("ref-456");
  });
});

describe("a device-preview UI run's prompts", () => {
  const ui = { ...job, ui: true, dev: { command: "pnpm start" } };
  const device = {
    ...ui,
    preview: { device: "ios" as const, port: 8081, link: "app://x?u=${url}" },
  };

  it("swaps the browser rules for device rules, in both prompts", () => {
    const builder = builderPrompt(device);
    expect(builder).toContain("tests on their own iPhone");
    expect(builder).toContain("port 8081");
    expect(builder).toContain("OR_PREVIEW_URL");
    const reviewer = reviewerPrompt(device, "c".repeat(40));
    expect(reviewer).toContain("Do not start another dev server");
    expect(reviewer).toContain("on their iPhone");
    for (const prompt of [builder, reviewer]) {
      expect(prompt).not.toMatch(/Chromium|Playwright|playwright|9222|browser/);
    }
  });

  it("keeps the browser rules for a UI run without a preview", () => {
    expect(builderPrompt(ui)).toContain("playwright-cli");
    expect(reviewerPrompt(ui, "c".repeat(40))).toContain("Chromium");
  });
});
