import { describe, expect, it } from "vitest";
import {
  branchFor,
  commitHeader,
  commitMessage,
  isReservedEnvName,
  parseSubmission,
  projectEnv,
  pullRequestTitle,
  runIdFor,
} from "@orchestrator/run-protocol";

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
  git: { name: "Ada Dev", email: "ada@example.test" },
  builder: "claude",
  reviewer: "codex",
  resolver: "claude",
  repairs: 1,
  pack: "UEFDSw==",
};

describe("runIdFor", () => {
  it("joins project, issue, and fingerprint prefix as a host-name-safe ID", () => {
    expect(runIdFor("todo-app", "todo-3.1", "1A2B3C4D5E6F")).toBe("todo-app-todo-3-1-1a2b3c4d");
  });
});

describe("parseSubmission", () => {
  it("takes a device preview, and a job without one is unchanged", () => {
    const preview = { device: "ios", port: 8081, link: "myapp://open?url=${url}" };
    expect(parseSubmission({ ...submission, preview }).job.preview).toEqual(preview);
    expect(parseSubmission(submission).job).not.toHaveProperty("preview");
  });

  it.each([
    [{ device: "android", port: 8081, link: "${url}" }, "job.preview.device"],
    [{ device: "ios", port: 0, link: "${url}" }, "job.preview.port"],
    [{ device: "ios", port: 65536, link: "${url}" }, "job.preview.port"],
    [{ device: "ios", port: 1.5, link: "${url}" }, "job.preview.port"],
    [{ device: "ios", port: 8081, link: "no address" }, "job.preview.link"],
    ["ios", "job.preview"],
  ])("refuses the device preview %j, naming %s", (preview, field) => {
    expect(() => parseSubmission({ ...submission, preview })).toThrow(field);
  });

  it("separates the job from the base pack and applies defaults", () => {
    const { job, pack } = parseSubmission({ ...submission, repairs: undefined });
    expect(pack).toBe("UEFDSw==");
    expect(job).not.toHaveProperty("pack");
    expect(job.repairs).toBe(1);
    expect(job.ui).toBe(false);
  });

  it("records the resolver, claude when the job names none", () => {
    expect(parseSubmission(submission).job.resolver).toBe("claude");
    expect(parseSubmission({ ...submission, resolver: "codex" }).job.resolver).toBe("codex");
    expect(parseSubmission({ ...submission, resolver: undefined }).job.resolver).toBe("claude");
  });

  it.each([
    [{ runId: "Bad ID" }, "job.runId is not a valid run ID"],
    [{ repo: "no-slash" }, "job.repo must be a GitHub owner/name"],
    [{ baseCommit: "main" }, "job.baseCommit must be a full commit hash"],
    [{ baseBranch: "main" }, "job.baseBranch must be staging"],
    [{ builder: "pi" }, "job.builder must be one of claude, codex"],
    [{ resolver: "pi" }, "job.resolver must be one of claude, codex"],
    [{ check: "" }, "job.check must be a non-empty string"],
    [{ repairs: -1 }, "job.repairs must be a whole number"],
    [{ runNumber: 0 }, "job.runNumber must be a positive whole number"],
    [{ runNumber: undefined }, "job.runNumber must be a positive whole number"],
    [{ ui: true }, "a ui issue needs the project's dev command"],
    [{ ui: true, dev: {} }, "job.dev.command must be a non-empty string"],
    [{ epic: { issue: "TD-01" } }, "job.epic.title must be a non-empty string"],
  ])("rejects %j", (change, message) => {
    expect(() => parseSubmission({ ...submission, ...change })).toThrow(message);
  });

  it("keeps publish false, and leaves it out when the job publishes", () => {
    expect(parseSubmission({ ...submission, publish: false }).job.publish).toBe(false);
    expect(parseSubmission(submission).job).not.toHaveProperty("publish");
    expect(parseSubmission({ ...submission, publish: true }).job).not.toHaveProperty("publish");
  });

  it("accepts a ui job with a dev server", () => {
    const { job } = parseSubmission({
      ...submission,
      ui: true,
      dev: { command: "pnpm dev" },
    });
    expect(job.dev).toEqual({ command: "pnpm dev" });
  });

  it("keeps a child's epic, and has none for an issue without one", () => {
    const epic = {
      issue: "TD-01",
      title: "Shared lists",
      description: "## Goal\nShare.",
      acceptance: "",
    };
    expect(parseSubmission({ ...submission, epic }).job.epic).toEqual(epic);
    expect(parseSubmission(submission).job).not.toHaveProperty("epic");
  });
});

describe("a run's pull request", () => {
  it("is titled after the issue and on a branch named after that title", () => {
    const job = { issue: "TD-07", title: "Add the todo list heading", issueType: "feature" };
    expect(pullRequestTitle(job)).toBe("[TD-07] Add the todo list heading");
    expect(branchFor(job)).toBe("feat/td-07-add-the-todo-list-heading");
  });

  it("keeps the branch short, cut at a word", () => {
    const job = {
      issue: "TD-12",
      title: "Let people sort completed todos by when they were finished",
    };
    expect(branchFor(job)).toBe("chore/td-12-let-people-sort-completed-todos-by");
  });
});

describe("a run's branch type", () => {
  it("follows the commit header's type, and slugs an epic child", () => {
    const job = { issue: "SF-03.1", title: "Fix it" };
    expect(branchFor({ ...job, issueType: "bug" })).toBe("fix/sf-03-1-fix-it");
    expect(branchFor({ ...job, issueType: "task" })).toBe("chore/sf-03-1-fix-it");
    expect(branchFor({ ...job, issueType: "feature" })).toBe("feat/sf-03-1-fix-it");
  });
});

describe("project values", () => {
  it("keeps the project's values and drops any name the runner uses", () => {
    expect(
      projectEnv(
        JSON.stringify({
          SUPABASE_KEY: "dev-key",
          GITHUB_TOKEN: "x",
          OR_AGENT_LOGIN: "x",
          NX_BASE: "x",
          PATH: "x",
          "bad-name": "x",
          COUNT: 3,
        }),
      ),
    ).toEqual({ SUPABASE_KEY: "dev-key" });
  });

  it("gives no values for nothing or for anything that is not a JSON object", () => {
    expect(projectEnv(undefined)).toEqual({});
    expect(projectEnv("")).toEqual({});
    expect(projectEnv("not json")).toEqual({});
    expect(projectEnv("[1]")).toEqual({});
  });

  it("reserves the runner's secrets, its settings, and every OR_ name", () => {
    for (const name of [
      "CLAUDE_CODE_OAUTH_TOKEN",
      "CODEX_AUTH_JSON",
      "HOME",
      "VITEST_MAX_WORKERS",
      "OR_X",
    ]) {
      expect(isReservedEnvName(name)).toBe(true);
    }
    expect(isReservedEnvName("NX_CLOUD_ACCESS_TOKEN")).toBe(false);
  });
});

describe("commit messages", () => {
  const job = { issue: "CP-01", title: "Show 50,000 coloring pages instead of 40,000" };
  it("types the header by the issue's type, lowercasing the title's first letter", () => {
    const header = "feat: show 50,000 coloring pages instead of 40,000 (CP-01)";
    expect(commitHeader({ ...job, issueType: "feature" })).toBe(header);
    expect(commitHeader({ ...job, issueType: "bug" })).toMatch(/^fix: /);
    expect(commitHeader({ ...job, issueType: "task" })).toMatch(/^chore: /);
    expect(commitHeader({ ...job, issueType: "chore" })).toMatch(/^chore: /);
    expect(commitHeader({ ...job, issueType: "mystery" })).toMatch(/^chore: /);
    expect(commitHeader(job)).toMatch(/^chore: /);
  });
  it("shortens a long title at a word and keeps the ID, without a trailing period", () => {
    const title = `${"word ".repeat(30)}end.`;
    const header = commitHeader({ issue: "CP-01", title, issueType: "bug" });
    expect(header.length).toBeLessThanOrEqual(100);
    expect(header).toMatch(/word \(CP-01\)$/);
    expect(commitHeader({ issue: "CP-02", title: "Fix it." })).toBe("chore: fix it (CP-02)");
  });
  it("puts the step in the body", () => {
    expect(commitMessage({ ...job, issueType: "feature" }, "Builder turn 2")).toBe(
      "feat: show 50,000 coloring pages instead of 40,000 (CP-01)\n\nBuilder turn 2\n",
    );
  });
});
