// Publishing a verified candidate from the Run object: the run's commits pushed to its branch,
// and its PR opened or updated, with the runner's token. The sandbox only answers questions about
// its own history and hands over its commits as a pack.
import {
  minorEnd,
  minorStart,
  stepsEnd,
  stepsStart,
  type Finished,
  type Published,
} from "@orchestrator/sandbox/results";
import type { GitHub, Pull } from "./github.ts";

// What publishing needs from the sandbox and the remote.
export type PublishDeps = {
  github: GitHub;
  // Which of `commits` are in the sandbox's `commit`.
  contained: (commit: string, commits: string[]) => Promise<string[]>;
  // Pushes `commit` to `branch`, replacing what is there when `force`.
  push: (commit: string, branch: string, force: boolean) => Promise<void>;
};

export type Target = {
  branch: string;
  base: string;
  // The run's base commit, which GitHub has on the base branch.
  baseCommit: string;
  commit: string;
  title: string;
  body: string;
  // The job's git email: commits with it on an earlier attempt's branch are the runner's own.
  email: string;
};

// Pushes the verified `commit` to the run's branch and opens its PR, or finds the open one.
// `expected` is the PR an earlier publish of this run opened. The branch may hold an earlier
// attempt at the issue, from a run stopped with ctrl close --keep-open and dispatched again: this
// run replaces it, but only when every commit it would drop is the runner's own, authored with
// the job's email.
export const publish = async (
  deps: PublishDeps,
  target: Target,
  expected = "",
): Promise<Published> => {
  const { github } = deps;
  const { branch, base, commit } = target;
  const before = await github.branchHead(branch);
  const known = (await github.pulls(branch, base)).filter((pull) => !pull.fork);
  let pr = known.find((pull) => pull.open && (!expected || pull.url === expected));
  if (expected && !pr)
    throw new Error(`The existing PR is no longer open against ${base}: ${expected}`);
  if (!pr) {
    // This commit already merged: nothing to publish.
    const merged = known.find((pull) => pull.merged && pull.head === commit);
    if (merged) return { url: merged.url, pushed: false };
  }
  let force = false;
  if (before && before !== commit && !(await deps.contained(commit, [before])).length) {
    // The branch holds commits the candidate does not: GitHub lists them from the base.
    const remote = (await github.compare(target.baseCommit, before))?.commits ?? [];
    const kept = new Set(
      await deps.contained(
        commit,
        remote.map((c) => c.sha),
      ),
    );
    const others = remote
      .filter((c) => !kept.has(c.sha) && c.email !== target.email)
      .map((c) => `${c.sha.slice(0, 7)} ${c.name} <${c.email}> ${c.subject}`);
    if (others.length) {
      throw new Error(
        `${branch} on GitHub has commits this run does not have, not all from the runner:\n${others.join("\n")}\nDelete the branch on GitHub, then retry.`,
      );
    }
    force = true;
  }
  if (before !== commit) await deps.push(commit, branch, force);
  if (!pr) {
    pr = await github.create({ title: target.title, branch, base, body: target.body });
  } else {
    const current = (await github.get(pr.number)).body;
    const body = updatedBody(current, target.body);
    if (body !== current) await github.setBody(pr.number, body);
    // A PR an earlier attempt opened as a draft is ready for review, like every runner PR.
    if (pr.draft) await github.markReady(pr.nodeId).catch(() => {});
  }
  return { url: pr.url, pushed: before !== commit };
};

// A new commit comes with a new review and a longer list of steps: only the runner's sections of
// the body (the steps, the minor findings) are replaced, and the rest stays as the person left
// it. The runner's section is the last pair, so a pair the person quoted above it is theirs.
export const updatedBody = (current: string, fresh: string) => {
  const section = (text: string, open: string, close: string) => {
    const start = text.lastIndexOf(open);
    const end = text.indexOf(close, start);
    return start >= 0 && end > start
      ? { start, end: end + close.length, text: text.slice(start, end + close.length) }
      : undefined;
  };
  const markers = [
    { open: stepsStart, close: stepsEnd, append: false, legacy: true },
    { open: minorStart, close: minorEnd, append: true, legacy: false },
  ];
  let body = current;
  for (const { open, close, append, legacy } of markers) {
    const replacement = section(fresh, open, close);
    if (!replacement) continue;
    const old = section(body, open, close);
    if (old) body = body.slice(0, old.start) + replacement.text + body.slice(old.end);
    else if (append) body = `${body.trimEnd()}\n\n${replacement.text}\n`;
    else if (legacy) {
      // A body from before the steps had markers: its numbered list under "## Steps" is the
      // runner's, and takes the markers now.
      const lists = [...body.matchAll(/^## Steps\n\n(?:\d+\. .*(?:\n|$))+/gm)];
      const last = lists.at(-1);
      if (last) {
        body = `${body.slice(0, last.index)}## Steps\n\n${replacement.text}\n${body.slice(last.index + last[0].length)}`;
      }
    }
  }
  return body;
};

// GitHub's mergeable state of the PR. GitHub computes it after a push and answers null until it
// has, so this asks again every `every` ms until `until` (the time to give up), then answers
// unknown.
export const mergeable = async (
  github: GitHub,
  pr: Pull | number,
  every: number,
  until: number,
): Promise<"mergeable" | "conflicting" | "unknown"> => {
  const number = typeof pr === "number" ? pr : pr.number;
  for (;;) {
    const state = (await github.get(number)).mergeable;
    if (state === false) return "conflicting";
    if (state === true) return "mergeable";
    if (Date.now() >= until) return "unknown";
    await new Promise((resolve) => setTimeout(resolve, every));
  }
};

// The PR's number from its URL, https://github.com/<owner>/<repo>/pull/<number>.
export const prNumber = (url: string) => {
  const number = Number(url.match(/\/pull\/(\d+)/)?.[1]);
  if (!number) throw new Error(`Not a PR URL: ${url}`);
  return number;
};

// The head of the run's merged PR; fails when it has not merged. With `published`, the commit
// the sandbox goes back to, it also fails unless that commit is in the merged head, so nothing is
// dropped for a finish that would then fail.
export const mergedHead = async (
  github: GitHub,
  target: { branch: string; base: string },
  expected = "",
  published = "",
) => {
  const merged =
    (await github.pulls(target.branch, target.base, "closed")).find(
      (pull) => pull.merged && !pull.fork && (!expected || pull.url === expected),
    )?.head ?? "";
  if (!merged) throw new Error(`The PR has not merged into ${target.base} yet.`);
  if (published && !(await github.contains(merged, published))) {
    throw new Error(`The last published commit ${published.slice(0, 7)} is not in the merged PR.`);
  }
  return merged;
};

// Before the run finishes: the sandbox holds nothing the merged PR does not. Commits pushed to the
// PR from elsewhere are fine; sandbox commits that never reached it are not. Then the run's branch
// goes from GitHub, when it is `own`, the branch this run created.
export const finish = async (
  github: GitHub,
  target: { branch: string; base: string },
  sandbox: { head: string; changes: string },
  merged: string,
  own: string = target.branch,
): Promise<Finished> => {
  if (sandbox.changes) {
    throw new Error(
      `The sandbox has uncommitted edits that are not in the merged PR. Publish them with update, or discard them, before finishing:\n${sandbox.changes}`,
    );
  }
  if (sandbox.head !== merged && !(await github.contains(merged, sandbox.head))) {
    throw new Error(
      `The sandbox has commits that are not in the merged PR (sandbox ${sandbox.head.slice(0, 7)}, PR head ${merged.slice(0, 7)}). Publish them with update, or reset the sandbox, before finishing.`,
    );
  }
  return { merged, branch: await removeBranch(github, target.branch, merged, own) };
};

// Deletes the run's own branch on GitHub once its PR merged: only the branch this run created, and
// only while it still points at the PR's head. A failure is a warning, never a reason not to finish.
const removeBranch = async (
  github: GitHub,
  branch: string,
  merged: string,
  own: string,
): Promise<Finished["branch"]> => {
  if (branch !== own) {
    return {
      state: "kept",
      message: `Kept ${branch} on GitHub: it is not this run's branch (${own}).`,
    };
  }
  try {
    const on = await github.branchHead(branch);
    if (!on) return { state: "deleted", message: `${branch} is already gone from GitHub.` };
    if (on !== merged) {
      return {
        state: "kept",
        message: `Kept ${branch} on GitHub: it moved after the merge (now ${on.slice(0, 7)}, the merged PR head is ${merged.slice(0, 7)}).`,
      };
    }
    try {
      await github.deleteBranch(branch);
    } catch (error) {
      if (!(await github.branchHead(branch))) {
        return { state: "deleted", message: `${branch} is already gone from GitHub.` };
      }
      throw error;
    }
    return { state: "deleted", message: `Deleted ${branch} on GitHub.` };
  } catch (error) {
    return {
      state: "warning",
      message: `Could not delete ${branch} on GitHub: ${(error as Error).message}`,
    };
  }
};
