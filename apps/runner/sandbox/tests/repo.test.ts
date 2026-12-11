import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { git, sandbox } from "./sandbox.ts";

describe("the run's checkout", () => {
  let box: ReturnType<typeof sandbox>;
  let base: string;

  beforeEach(() => {
    box = sandbox();
    const project = box.project();
    base = project.base;
    const out = box.run(
      [
        ...["checkout", "--branch", "or/TD-05", "--base", base],
        ...["--git-name", "Ada Dev", "--git-email", "ada@example.test"],
      ],
      project.pack,
    );
    expect(out.error).toBe("");
    expect(out.result).toEqual({ repo: box.repo });
  });
  afterEach(() => box.cleanup());

  it("checks out the base on the run's branch, as the project's git identity, with the workspace laid out", () => {
    expect(git(box.repo, "branch", "--show-current")).toBe("or/TD-05");
    expect(git(box.repo, "rev-parse", "HEAD")).toBe(base);
    // A snapshot of the base: its history is that one commit.
    expect(git(box.repo, "log", "--format=%H")).toBe(base);
    expect(git(box.repo, "rev-parse", "--is-shallow-repository")).toBe("true");
    expect(git(box.repo, "status", "--porcelain")).toBe("");
    expect(git(box.repo, "config", "user.email")).toBe("ada@example.test");
    expect(git(box.repo, "config", "user.name")).toBe("Ada Dev");
    expect(readFileSync(join(box.repo, ".git/info/exclude"), "utf8")).toContain(
      "node_modules/\n.playwright-cli/\n",
    );
    for (const path of ["runs", "logs/checks.log", "logs/dev.log"]) {
      expect(existsSync(join(box.ws, path))).toBe(true);
    }
  });

  it("commits the working tree, and reports when there was nothing to commit", () => {
    writeFileSync(join(box.repo, "done.ts"), "export const done = true;\n");
    const first = box.run(["commit"], "Record completion time").result;
    expect(first).toEqual({ commit: git(box.repo, "rev-parse", "HEAD"), changed: true });
    expect(git(box.repo, "log", "-1", "--format=%s|%an <%ae>|%cn <%ce>")).toBe(
      "Record completion time|Ada Dev <ada@example.test>|Ada Dev <ada@example.test>",
    );
    expect(git(box.repo, "log", "-1", "--format=%b")).toBe("");
    expect(box.run(["commit"], "Nothing").result).toEqual({ commit: first.commit, changed: false });
    // Ignored output never goes into a candidate.
    mkdirSync(join(box.repo, "node_modules/left-pad"), { recursive: true });
    writeFileSync(join(box.repo, "node_modules/left-pad/index.js"), "");
    expect(box.run(["commit"], "Only ignored files").result.changed).toBe(false);
  });

  it("ends a commit of an agent's changes with its Co-Authored-By trailer", () => {
    writeFileSync(join(box.repo, "a.ts"), "a\n");
    box.run(["commit", "--agent", "claude"], "First");
    expect(git(box.repo, "log", "-1", "--format=%B").trimEnd()).toBe(
      "First\n\nCo-Authored-By: Claude <noreply@anthropic.com>",
    );
    writeFileSync(join(box.repo, "b.ts"), "b\n");
    box.run(["commit", "--agent", "codex"], "Second");
    expect(git(box.repo, "log", "-1", "--format=%B").trimEnd()).toBe(
      "Second\n\nCo-Authored-By: Codex <noreply@openai.com>",
    );
  });

  it("verifies the checkout is exactly the candidate", () => {
    expect(box.run(["verify", "--commit", base])).toMatchObject({ status: 0, result: {} });
    writeFileSync(join(box.repo, "stray.txt"), "x");
    expect(box.run(["verify", "--commit", base])).toMatchObject({
      status: 1,
      error: "The checkout has changes that are not in the candidate:\n?? stray.txt",
    });
    expect(box.run(["verify", "--commit", "0".repeat(40)]).error).toBe(
      `HEAD is ${base.slice(0, 7)}, not the candidate 0000000.`,
    );
  });

  it("stashes what a check wrote, and refuses a HEAD that moved", () => {
    expect(
      box.run(["settle", "--commit", base, "--name", "files written by check-1"]).result,
    ).toEqual({ stashed: [] });
    writeFileSync(join(box.repo, "README.md"), "# Formatted\n");
    writeFileSync(join(box.repo, "coverage.txt"), "90%");
    expect(
      box.run(["settle", "--commit", base, "--name", "files written by check-1"]).result,
    ).toEqual({ stashed: ["README.md", "coverage.txt"] });
    expect(git(box.repo, "status", "--porcelain")).toBe("");
    expect(git(box.repo, "stash", "list", "--format=%s")).toBe(
      "On or/TD-05: files written by check-1",
    );
    expect(box.run(["settle", "--commit", "0".repeat(40), "--name", "x"]).error).toBe(
      "HEAD moved during the check.",
    );
  });

  it("restores the published commit, and checks out a candidate for review", () => {
    writeFileSync(join(box.repo, "round.ts"), "1");
    const round = box.run(["commit"], "Round").result.commit;
    writeFileSync(join(box.repo, "scratch.txt"), "x");
    expect(box.run(["restore", "--commit", base]).result).toEqual({});
    expect(git(box.repo, "rev-parse", "HEAD")).toBe(base);
    expect(existsSync(join(box.repo, "scratch.txt"))).toBe(false);

    const review = box.run(["review-checkout", "--name", "review-1", "--commit", round]).result;
    expect(review).toEqual({ dir: join(box.ws, "review-1") });
    expect(git(review.dir, "rev-parse", "HEAD")).toBe(round);
    // Again, for a retried review, replaces the earlier checkout.
    expect(box.run(["review-checkout", "--name", "review-1", "--commit", base]).status).toBe(0);
    expect(git(review.dir, "rev-parse", "HEAD")).toBe(base);
  });

  it("says how to call it", () => {
    expect(box.run(["verify"])).toMatchObject({
      status: 1,
      error: expect.stringContaining("Usage:"),
    });
    expect(box.run(["unknown"]).status).toBe(1);
  });
});
