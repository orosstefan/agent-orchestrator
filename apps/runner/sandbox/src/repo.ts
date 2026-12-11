// The run's checkout: the base from the submitted base pack on the run's branch, the candidate
// commits, and the checks around them.
import { lstatSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fail, run } from "./command.ts";
import type { Checkout, Commit, Head, Markers, ReviewCheckout, Settled } from "./results.ts";
import type { Workspace } from "./workspace.ts";

const git = (ws: Workspace, args: string[], input?: string | Buffer) =>
  run("git", args, { cwd: ws.repo, input });

// Creates the workspace and checks out `base` on `branch` from the base pack: a git pack of the
// base commit and its tree, without its ancestors. The checkout is shallow, its history that one
// commit. Every commit in it is authored and committed as `identity`, the project's git identity.
export const checkout = (
  ws: Workspace,
  pack: Buffer,
  branch: string,
  base: string,
  identity: { name: string; email: string },
): Checkout => {
  mkdirSync(ws.runs, { recursive: true });
  mkdirSync(ws.logs, { recursive: true });
  for (const log of ["checks", "dev"])
    writeFileSync(join(ws.logs, `${log}.log`), "", { flag: "a" });
  rmSync(ws.repo, { recursive: true, force: true });
  run("git", ["init", "-q", "-b", branch, ws.repo]);
  git(ws, ["index-pack", "--stdin"], pack);
  writeFileSync(join(ws.repo, ".git/shallow"), `${base}\n`);
  git(ws, ["update-ref", `refs/heads/${branch}`, base]);
  git(ws, ["reset", "-q", "--hard"]);
  git(ws, ["config", "user.name", identity.name]);
  git(ws, ["config", "user.email", identity.email]);
  // Installed dependencies and the agents' Playwright CLI output never go into a candidate, even
  // in a project without a .gitignore for them; commit adds everything else.
  writeFileSync(join(ws.repo, ".git/info/exclude"), "node_modules/\n.playwright-cli/\n", {
    flag: "a",
  });
  return { repo: ws.repo };
};

// Commits the working tree, completing a merge that waits for it; `changed` is false when there
// was nothing to commit. `agent` is the agent whose changes these are: its Co-Authored-By trailer
// ends the message. A merge that applied cleanly has no agent and no trailer.
const trailers: Record<string, string> = {
  claude: "Co-Authored-By: Claude <noreply@anthropic.com>",
  codex: "Co-Authored-By: Codex <noreply@openai.com>",
};
export const commit = (ws: Workspace, message: string, agent?: string): Commit => {
  if (agent !== undefined && !trailers[agent]) fail(`Unknown agent for the trailer: ${agent}`);
  git(ws, ["add", "-A"]);
  // A merge in progress is committed even when its result equals the branch's own tree.
  const merging = succeeds(ws, ["rev-parse", "-q", "--verify", "MERGE_HEAD"]);
  const changed = merging || !succeeds(ws, ["diff", "--cached", "--quiet"]);
  if (changed) {
    const full = agent ? `${message.trimEnd()}\n\n${trailers[agent]}\n` : message;
    git(ws, ["commit", "-q", "-F", "-"], full);
  }
  return { commit: git(ws, ["rev-parse", "HEAD"]), changed };
};

// The commit the branch is at.
export const head = (ws: Workspace): Head => ({ commit: git(ws, ["rev-parse", "HEAD"]) });

// Whether a git command that answers with its exit status succeeds.
const succeeds = (ws: Workspace, args: string[]) => {
  try {
    git(ws, args);
    return true;
  } catch {
    return false;
  }
};

const dirty = (ws: Workspace) => git(ws, ["status", "--porcelain"]) !== "";

// Before a check: the checkout must be exactly the candidate the check verifies.
export const verify = (ws: Workspace, candidate: string) => {
  const head = git(ws, ["rev-parse", "HEAD"]);
  if (head !== candidate)
    fail(`HEAD is ${head.slice(0, 7)}, not the candidate ${candidate.slice(0, 7)}.`);
  if (dirty(ws))
    fail(
      `The checkout has changes that are not in the candidate:\n${git(ws, ["status", "--short"])}`,
    );
  return {};
};

// After a check: HEAD must still be the candidate. Files the check wrote, such as formatter
// output, go to a git stash, so the checkout stays the verified candidate and nothing is lost.
export const settle = (ws: Workspace, candidate: string, name: string): Settled => {
  if (git(ws, ["rev-parse", "HEAD"]) !== candidate) fail("HEAD moved during the check.");
  const status = git(ws, ["status", "--porcelain"]);
  if (!status) return { stashed: [] };
  const stashed = status.split("\n").map((line) => line.slice(3).trim());
  git(ws, ["stash", "push", "-q", "-u", "-m", name]);
  return { stashed };
};

// Abandoning a round after the PR opened: the checkout goes back to the published commit.
export const restore = (ws: Workspace, published: string) => {
  git(ws, ["reset", "-q", "--hard", published]);
  git(ws, ["clean", "-qfd"]);
  return {};
};

// A separate checkout of a candidate, for the reviewer.
export const reviewCheckout = (ws: Workspace, name: string, candidate: string): ReviewCheckout => {
  const dir = ws.review(name);
  rmSync(dir, { recursive: true, force: true });
  git(ws, ["worktree", "prune"]);
  git(ws, ["worktree", "add", "-q", "--detach", dir, candidate]);
  return { dir };
};

// The files, of those a merge left conflicted, that still hold conflict markers. A file's
// conflict-marker-size attribute (7 by default) is the length Git wrote its markers with. Nothing
// is staged and no path goes through Git's quoting, so a file that was deleted, or whose name
// Git would quote, is handled like any other.
export const markers = (ws: Workspace, files: string[]): Markers => {
  if (!files.length) return { files: [] };
  const sizes = new Map<string, number>();
  const attributes = git(ws, [
    ...["--literal-pathspecs", "check-attr", "-z", "conflict-marker-size", "--"],
    ...files,
  ]).split("\0");
  for (let i = 0; i + 2 < attributes.length; i += 3) {
    sizes.set(attributes[i], Number(attributes[i + 2]) || 7);
  }
  return {
    files: files.filter((file) => {
      const path = join(ws.repo, file);
      // A symbolic link, or anything else that is not a file, holds no markers.
      if (!lstatSync(path, { throwIfNoEntry: false })?.isFile()) return false;
      const size = sizes.get(file) ?? 7;
      const marker = new RegExp(`^(<{${size}}|={${size}}|>{${size}}|\\|{${size}})( |$)`);
      // Each marker-like line with the line before it, as the file has them (line endings
      // aside), counted: a pair that a side had once covers once.
      const pairs = (text: string) => {
        const counts = new Map<string, number>();
        const lines = text.split("\n").map((line) => line.replace(/\r$/, ""));
        lines.forEach((line, i) => {
          if (!marker.test(line)) return;
          const pair = `${i ? lines[i - 1] : "\0"}\n${line}`;
          counts.set(pair, (counts.get(pair) ?? 0) + 1);
        });
        return counts;
      };
      // A line like these that a side already had in the same place, such as a heading
      // underlined with equals signs, is the file's own, not a leftover of the merge.
      const own = new Map<string, number>();
      for (const side of ["HEAD", "MERGE_HEAD"]) {
        try {
          for (const [pair, n] of pairs(git(ws, ["show", `${side}:${file}`]))) {
            own.set(pair, Math.max(own.get(pair) ?? 0, n));
          }
        } catch {}
      }
      return [...pairs(readFileSync(path, "utf8"))].some(([pair, n]) => n > (own.get(pair) ?? 0));
    }),
  };
};
