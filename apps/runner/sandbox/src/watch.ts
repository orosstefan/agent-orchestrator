// The watch while the run's PR is open. It waits until a turn the person typed in the builder tab
// ends with the checkout changed from the published commit ("edited"; turns that change nothing
// keep it waiting), or the PR has merged ("merged"). The sandbox never asks GitHub: the Run object
// reads the PR every 30 seconds while the watch runs and leaves its state in a file, which the
// watch reads every tick. The first time the PR conflicts with staging (unless the caller
// already knows) the watch ends as "conflict", which only reports it. The person's answer resolve,
// which the runner leaves as a request file, ends it as "resolve". Each tick it first looks at
// the turns that ended, then at the PR's state, and looks at the turns once more after reading
// it. The branch's commit from before the turn comes from or-agent, which records it when the
// agent's prompt-submit hook runs, Claude Code's or Codex's. A turn without that record starts
// where the previous turn ended, or where the watch began.
import { existsSync, readFileSync, rmSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { readPrState } from "./branch.ts";
import { run } from "./command.ts";
import type { Watched } from "./results.ts";
import type { Workspace } from "./workspace.ts";

export const watch = async (
  ws: Workspace,
  published: string,
  tick: number,
  // The PR is already known to conflict, so the watch does not report it again.
  conflicting = false,
  // The count of the person's turns to start from, when turns before the watch are still to be
  // handled; the count when the watch starts by default.
  turnsBefore?: number,
): Promise<Watched> => {
  const lines = (file: string) =>
    existsSync(file) ? readFileSync(file, "utf8").split("\n").slice(0, -1) : [];
  const turns = ws.personTurns("builder");
  const count = () => lines(turns).filter(Boolean).length;
  const state = () => {
    const read = readPrState(ws);
    // Not yet read, or not yet computed: neither conflicting nor clear.
    return { merged: read?.merged ?? false, conflicts: read?.conflicts ?? undefined };
  };
  const head = () => run("git", ["rev-parse", "HEAD"], { cwd: ws.repo });
  const dirty = () => run("git", ["status", "--porcelain"], { cwd: ws.repo }) !== "";
  const began = head();
  // Where the first of the turns that ended since `seen` started.
  const before = (turn: number) => {
    const started = lines(ws.personTurnStarts("builder"))[turn];
    if (started) return started;
    return (turn > 0 && lines(ws.personTurnEnds("builder"))[turn - 1]) || began;
  };
  let seen = turnsBefore ?? count();
  // Looks at the turns that ended; the watch's answer when one left changes.
  const ended = (): Watched | undefined => {
    const now = count();
    if (now <= seen) return undefined;
    const from = before(seen);
    seen = now;
    if (dirty() || head() !== published || head() !== from)
      return { outcome: "edited", before: from };
  };
  let cleared = false;
  for (;;) {
    const edited = ended();
    if (edited) return edited;
    if (existsSync(ws.resolveRequest)) {
      rmSync(ws.resolveRequest);
      return { outcome: "resolve" };
    }
    const now = state();
    const late = ended();
    if (late) return late;
    if (now.merged) return { outcome: "merged" };
    if (now.conflicts && !conflicting)
      return { outcome: "conflict", ...(cleared ? { cleared } : {}) };
    if (now.conflicts === false) {
      conflicting = false;
      cleared = true;
    }
    await sleep(tick);
  }
};
