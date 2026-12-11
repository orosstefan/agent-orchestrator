// The run's branch, as the Run object needs it to publish and to bring in staging. The sandbox
// has no GitHub credentials and never talks to GitHub: it answers questions about its own history,
// hands over its commits as a git pack, and takes in staging's commits as one.
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { fail, run, runBytes } from "./command.ts";
import type { BroughtIn, Contained, Moved, PrState, Status } from "./results.ts";
import type { Workspace } from "./workspace.ts";

const git = (ws: Workspace, args: string[], input?: string | Buffer) =>
  run("git", args, { cwd: ws.repo, input });

const succeeds = (ws: Workspace, args: string[]) => {
  try {
    git(ws, args);
    return true;
  } catch {
    return false;
  }
};

const isAncestor = (ws: Workspace, ancestor: string, commit: string) =>
  succeeds(ws, ["merge-base", "--is-ancestor", ancestor, commit]);

// What a builder turn added to the branch since `from`, oldest first. With `published`, the
// commit the runner last pushed, also the ones that are not in it, for the Run object to look
// for on GitHub.
export const moved = (ws: Workspace, from: string, published?: string): Moved => {
  const headNow = git(ws, ["rev-parse", "HEAD"]);
  const commits = git(ws, ["rev-list", "--reverse", `${from}..${headNow}`])
    .split("\n")
    .filter(Boolean);
  const result: Moved = { head: headNow, moved: headNow !== from, commits };
  if (published) {
    result.unpublished = commits.filter((commit) => !isAncestor(ws, commit, published));
  }
  return result;
};

// Which of `commits` are in `commit`. A commit the sandbox does not have is not.
export const contained = (ws: Workspace, commit: string, commits: string[]): Contained => ({
  commits: commits.filter((sha) => /^[0-9a-f]{40}$/.test(sha) && isAncestor(ws, sha, commit)),
});

// The objects of `commit` that the base snapshot does not hold, as a git pack: what GitHub needs
// to take the run's branch, since it has the base.
export const packSince = (ws: Workspace, base: string, commit: string) => {
  const objects = git(ws, ["rev-list", "--objects", commit, `^${base}`]);
  return runBytes("git", ["pack-objects", "-q", "--stdout"], {
    cwd: ws.repo,
    input: `${objects}\n`,
  });
};

// The checkout's commit, and its uncommitted changes as git status --short lists them.
export const status = (ws: Workspace): Status => ({
  head: git(ws, ["rev-parse", "HEAD"]),
  changes: git(ws, ["status", "--short"]),
});

// The PR's state as the Run object last read it from GitHub, for the watch; none clears it, as
// the Run object does before each watch, so a watch never reads an earlier one's state.
export const writePrState = (ws: Workspace, state: PrState | null) => {
  if (state) writeFileSync(ws.prState, `${JSON.stringify(state)}\n`);
  else rmSync(ws.prState, { force: true });
};

export const readPrState = (ws: Workspace): PrState | undefined => {
  try {
    return JSON.parse(readFileSync(ws.prState, "utf8")) as PrState;
  } catch {
    return undefined;
  }
};

// Brings staging, as the Run object fetched it from GitHub, into the run's branch without
// committing, so conflicts stay in the checkout as markers. `pack` holds staging's commits since
// the base, and `tip` is its commit. The checkout must hold no changes.
export const bringIn = (ws: Workspace, tip: string, pack: Buffer): BroughtIn => {
  if (pack.length) git(ws, ["index-pack", "--stdin", "--fix-thin"], pack);
  if (!succeeds(ws, ["cat-file", "-e", `${tip}^{commit}`])) {
    fail(`The pack of staging does not hold its commit ${tip.slice(0, 7)}.`);
  }
  if (git(ws, ["status", "--porcelain"])) {
    fail(`The checkout has changes that are not committed:\n${git(ws, ["status", "--short"])}`);
  }
  if (isAncestor(ws, tip, "HEAD")) return { state: "up-to-date", base: tip, files: [] };
  try {
    git(ws, ["-c", "core.hooksPath=/dev/null", "merge", "-q", "--no-commit", "--no-ff", tip]);
    return { state: "clean", base: tip, files: [] };
  } catch (error) {
    // NUL-separated, so Git does not quote a name such as café.txt.
    const files = git(ws, ["diff", "--name-only", "-z", "--diff-filter=U"])
      .split("\0")
      .filter(Boolean);
    if (!files.length) throw error;
    return { state: "conflicted", base: tip, files };
  }
};
