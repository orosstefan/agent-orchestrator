// Publishing and finishing from the Run object, against the fake GitHub over HTTP: isomorphic-git
// pushes and fetches from the run's base snapshot, and the REST client opens, updates, and checks
// the PR. The sandbox's side is a local shallow checkout, as the run's sandbox has.
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { minorEnd, minorStart, stepsEnd, stepsStart } from "@orchestrator/sandbox/results";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { fetchBranch, pushCommit } from "../src/git-remote.ts";
import { GitHub } from "../src/github.ts";
import {
  finish,
  mergeable,
  mergedHead,
  prNumber,
  publish,
  updatedBody,
  type PublishDeps,
} from "../src/publish.ts";
import { fakeGitHub, type FakeGitHub } from "./fake-github.ts";

const repo = "sample-owner/todo-app";
const token = "test-github-token";
const branch = "or/TD-05";
const email = "ada@example.test";
const pr1 = `https://github.test/${repo}/pull/1`;

const env = (name: string, mail: string) => ({
  ...process.env,
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: name,
  GIT_AUTHOR_EMAIL: mail,
  GIT_COMMITTER_NAME: name,
  GIT_COMMITTER_EMAIL: mail,
});
const git = (
  cwd: string,
  args: string[],
  input?: Buffer,
  as: NodeJS.ProcessEnv = env("Ada Dev", email),
) => execFileSync("git", args, { cwd, input, env: as, encoding: "utf8" }).trim();
const bytes = (cwd: string, script: string) => execFileSync("sh", ["-c", script], { cwd });

describe("publishing from the Run object", () => {
  let fake: FakeGitHub;
  let root: string;
  let source: string;
  let box: string;
  let base: string;
  let basePack: Buffer;
  let github: GitHub;

  const remote = () => ({ url: `${fake.git}/${repo}.git`, token });
  const commit = (cwd: string, file: string, content = file, as?: NodeJS.ProcessEnv) => {
    writeFileSync(join(cwd, file), content);
    git(cwd, ["add", "-A"], undefined, as);
    git(cwd, ["commit", "-q", "-m", `Add ${file}`], undefined, as);
    return git(cwd, ["rev-parse", "HEAD"]);
  };
  const isAncestor = (ancestor: string, of: string) => {
    try {
      git(box, ["merge-base", "--is-ancestor", ancestor, of]);
      return true;
    } catch {
      return false;
    }
  };
  const deps: () => PublishDeps = () => ({
    github,
    contained: async (inside, commits) => commits.filter((sha) => isAncestor(sha, inside)),
    push: async (pushed, to, force) =>
      pushCommit(
        remote(),
        { base, pack: basePack },
        bytes(box, `git rev-list --objects ${pushed} ^${base} | git pack-objects -q --stdout`),
        pushed,
        to,
        force,
      ),
  });
  const target = (candidate: string, body = "Implements TD-05.") => ({
    branch,
    base: "staging",
    baseCommit: base,
    commit: candidate,
    title: "[TD-05] Show completion time",
    body,
    email,
  });

  beforeEach(async () => {
    fake = await fakeGitHub(token);
    root = mkdtempSync(join(tmpdir(), "or-publish-"));
    // The project on GitHub: staging with history, the run's base at its tip.
    source = join(root, "source");
    git(root, ["init", "-q", "-b", "staging", source]);
    commit(source, "README.md", "# Todo\n");
    base = commit(source, "notes.txt", "notes\n");
    fake.seed(repo, source, base);
    // The sandbox: the base snapshot, shallow, as dispatch sends it.
    basePack = bytes(
      source,
      `git rev-list --objects --no-walk ${base} | git pack-objects -q --stdout`,
    );
    box = join(root, "box");
    git(root, ["init", "-q", "-b", branch, box]);
    git(box, ["index-pack", "--stdin"], basePack);
    writeFileSync(join(box, ".git/shallow"), `${base}\n`);
    git(box, ["update-ref", `refs/heads/${branch}`, base]);
    git(box, ["reset", "-q", "--hard"]);
    github = new GitHub(fake.api, repo, token);
  });
  afterEach(async () => {
    await fake.close();
    rmSync(root, { recursive: true, force: true });
  });

  it("pushes the run's commits from the snapshot and opens a ready PR into staging", async () => {
    const candidate = commit(box, "feature.txt");
    expect(await publish(deps(), target(candidate))).toEqual({
      url: pr1,
      pushed: true,
    });
    // The same commit IDs on GitHub as in the sandbox.
    expect(fake.branchHead(repo, branch)).toBe(candidate);
    expect(fake.file(repo, branch, "feature.txt")).toBe("feature.txt");
    expect(fake.pulls(repo)).toMatchObject([
      { head: branch, base: "staging", title: "[TD-05] Show completion time", draft: false },
    ]);
    // Published again, nothing is pushed and the same PR is found.
    expect(await publish(deps(), target(candidate), pr1)).toEqual({
      url: pr1,
      pushed: false,
    });
    expect(fake.pulls(repo)).toHaveLength(1);
    // A later commit goes to the same PR.
    const later = commit(box, "later.txt");
    expect(await publish(deps(), target(later), pr1)).toMatchObject({
      pushed: true,
    });
    expect(fake.branchHead(repo, branch)).toBe(later);
  });

  it("refuses a push with the wrong token, naming GitHub's answer", async () => {
    const candidate = commit(box, "feature.txt");
    await expect(
      pushCommit(
        { ...remote(), token: "wrong" },
        { base, pack: basePack },
        bytes(box, `git rev-list --objects ${candidate} ^${base} | git pack-objects -q --stdout`),
        candidate,
        branch,
        false,
      ),
    ).rejects.toThrow();
    expect(fake.branchHead(repo, branch)).toBe("");
  });

  it("retries a refused PR create after the push succeeded", async () => {
    const candidate = commit(box, "feature.txt");
    fake.refuseCreate(true);
    await expect(publish(deps(), target(candidate))).rejects.toThrow(
      "GitHub refused to create the PR",
    );
    expect(fake.branchHead(repo, branch)).toBe(candidate);
    fake.refuseCreate(false);
    expect(await publish(deps(), target(candidate))).toEqual({
      url: pr1,
      pushed: false,
    });
  });

  describe("a branch an earlier attempt left on GitHub", () => {
    // An earlier attempt's branch, from a full clone of GitHub, and its draft PR.
    const earlier = async (as: NodeJS.ProcessEnv) => {
      const clone = join(root, "earlier");
      git(root, ["clone", "-q", "-b", "staging", join(fake.repository(repo)), clone]);
      const old = commit(clone, "old.txt", "old", as);
      git(clone, ["push", "-q", "origin", `HEAD:refs/heads/${branch}`]);
      await fetch(`${fake.api}/repos/${repo}/pulls`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}` },
        body: JSON.stringify({
          title: "old",
          head: branch,
          base: "staging",
          body: "",
          draft: true,
        }),
      });
      return old;
    };

    it("is replaced when every commit it would drop is the runner's own, and its draft PR made ready", async () => {
      await earlier(env("Ada Dev", email));
      const candidate = commit(box, "feature.txt");
      expect(await publish(deps(), target(candidate))).toEqual({
        url: pr1,
        pushed: true,
      });
      expect(fake.branchHead(repo, branch)).toBe(candidate);
      expect(fake.pulls(repo)[0].draft).toBe(false);
    });

    it("is refused when it has someone else's commits, listing them", async () => {
      const old = await earlier(env("Someone", "someone@example.test"));
      const candidate = commit(box, "feature.txt");
      await expect(publish(deps(), target(candidate))).rejects.toThrow(
        `${branch} on GitHub has commits this run does not have, not all from the runner:\n${old.slice(0, 7)} Someone <someone@example.test> Add old.txt\nDelete the branch on GitHub, then retry.`,
      );
      expect(fake.branchHead(repo, branch)).toBe(old);
    });
  });

  it("refuses a PR that is no longer open, and leaves an already merged commit alone", async () => {
    const candidate = commit(box, "feature.txt");
    await publish(deps(), target(candidate));
    fake.merge(repo, 1);
    await expect(publish(deps(), target(candidate), pr1)).rejects.toThrow(
      `The existing PR is no longer open against staging: ${pr1}`,
    );
    expect(await publish(deps(), target(candidate))).toEqual({
      url: pr1,
      pushed: false,
    });
  });

  it("answers GitHub's mergeable state, asking again while GitHub computes it", async () => {
    await publish(deps(), target(commit(box, "feature.txt")));
    expect(await mergeable(github, 1, 10, Date.now() + 1000)).toBe("mergeable");
    fake.setMergeable(repo, 1, false);
    expect(await mergeable(github, 1, 10, Date.now() + 1000)).toBe("conflicting");
    fake.setMergeable(repo, 1, null);
    expect(await mergeable(github, 1, 10, Date.now() + 50)).toBe("unknown");
    expect(prNumber("https://github.com/sample-owner/todo-app/pull/12")).toBe(12);
  });

  it("fetches staging's new commits as a pack the sandbox can merge, and notices a staging without the base", async () => {
    git(source, ["checkout", "-q", "staging"]);
    const tip = commit(source, "staging.txt");
    fake.seed(repo, source, tip);
    const fetched = await fetchBranch(remote(), { base, pack: basePack }, "staging");
    expect(fetched).toMatchObject({ tip, contains: true });
    git(box, ["index-pack", "--stdin", "--fix-thin"], Buffer.from(fetched.pack));
    expect(git(box, ["cat-file", "-t", tip])).toBe("commit");
    // Staging rewritten without the run's base.
    const other = join(root, "other");
    git(root, ["init", "-q", "-b", "staging", other]);
    const unrelated = commit(other, "other.txt");
    fake.seed(repo, other, unrelated);
    expect(await fetchBranch(remote(), { base, pack: basePack }, "staging")).toMatchObject({
      tip: unrelated,
      contains: false,
    });
  });

  describe("finishing", () => {
    const where = { branch, base: "staging" };

    it("needs the PR merged, then accepts the sandbox's commits in it and deletes the branch", async () => {
      const candidate = commit(box, "feature.txt");
      await publish(deps(), target(candidate));
      await expect(mergedHead(github, where)).rejects.toThrow(
        "The PR has not merged into staging yet.",
      );
      fake.merge(repo, 1);
      expect(await mergedHead(github, where, pr1, candidate)).toBe(candidate);
      expect(await finish(github, where, { head: candidate, changes: "" }, candidate)).toEqual({
        merged: candidate,
        branch: { state: "deleted", message: `Deleted ${branch} on GitHub.` },
      });
      expect(fake.branchHead(repo, branch)).toBe("");
      expect(
        (await finish(github, where, { head: candidate, changes: "" }, candidate)).branch,
      ).toEqual({ state: "deleted", message: `${branch} is already gone from GitHub.` });
    });

    it("refuses sandbox edits and commits that never reached the PR", async () => {
      const candidate = commit(box, "feature.txt");
      await publish(deps(), target(candidate));
      fake.merge(repo, 1);
      await expect(
        finish(github, where, { head: candidate, changes: "?? late.txt" }, candidate),
      ).rejects.toThrow(
        "The sandbox has uncommitted edits that are not in the merged PR. Publish them with update, or discard them, before finishing:\n?? late.txt",
      );
      const late = commit(box, "late.txt");
      await expect(finish(github, where, { head: late, changes: "" }, candidate)).rejects.toThrow(
        `The sandbox has commits that are not in the merged PR (sandbox ${late.slice(0, 7)}, PR head ${candidate.slice(0, 7)}).`,
      );
      await expect(mergedHead(github, where, "", late)).rejects.toThrow(
        `The last published commit ${late.slice(0, 7)} is not in the merged PR.`,
      );
    });

    it("keeps a branch that moved after the merge, and one that is not a run branch", async () => {
      const candidate = commit(box, "feature.txt");
      await publish(deps(), target(candidate));
      fake.merge(repo, 1);
      const moved = commit(box, "moved.txt");
      await deps().push(moved, branch, false);
      expect(
        (await finish(github, where, { head: candidate, changes: "" }, candidate)).branch,
      ).toEqual({
        state: "kept",
        message: `Kept ${branch} on GitHub: it moved after the merge (now ${moved.slice(0, 7)}, the merged PR head is ${candidate.slice(0, 7)}).`,
      });
      expect(
        (
          await finish(
            github,
            { branch: "feature", base: "staging" },
            { head: candidate, changes: "" },
            candidate,
            branch,
          )
        ).branch,
      ).toEqual({
        state: "kept",
        message: `Kept feature on GitHub: it is not this run's branch (${branch}).`,
      });
    });
  });
});

describe("the PR body on a republish", () => {
  const steps = (items: string[]) =>
    `${stepsStart}\n${items.map((item, i) => `${i + 1}. ${item}`).join("\n")}\n${stepsEnd}`;
  const minor = (text: string) => `${minorStart}\n${text}\n${minorEnd}`;

  it("replaces only the runner's sections, keeping the person's edits", () => {
    const current = `Notes by the person.\n\n## Steps\n\n${steps(["Build"])}\n\n${minor("old finding")}\n`;
    const fresh = `Generated.\n\n## Steps\n\n${steps(["Build", "Review"])}\n\n${minor("new finding")}\n`;
    expect(updatedBody(current, fresh)).toBe(
      `Notes by the person.\n\n## Steps\n\n${steps(["Build", "Review"])}\n\n${minor("new finding")}\n`,
    );
  });

  it("adds the minor findings to a body without them, and marks an old numbered list of steps", () => {
    const current = "Description.\n\n## Steps\n\n1. Build\n";
    const fresh = `## Steps\n\n${steps(["Build", "Review"])}\n\n${minor("finding")}`;
    expect(updatedBody(current, fresh)).toBe(
      `Description.\n\n## Steps\n\n${steps(["Build", "Review"])}\n\n${minor("finding")}\n`,
    );
  });

  it("leaves a body alone when the fresh one has no runner sections", () => {
    expect(updatedBody("Person's text.", "Generated.")).toBe("Person's text.");
  });
});
