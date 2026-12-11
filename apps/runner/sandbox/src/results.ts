// What each or-sandbox verb prints on success, one JSON object, for the Run object that calls it.
// Plain types with no runtime code, so the runner's Workers build imports them as types only.

export type Checkout = { repo: string };
export type Commit = { commit: string; changed: boolean };
export type Head = { commit: string };
// Whether a builder turn moved the branch off `from` (a rewind counts), and the commits it
// added since `from`, oldest first. `unpublished` is those not in the commit the runner last
// pushed, which the sandbox lists for the Run object; `onGithub` is how many of them the PR on
// GitHub already holds, which the Run object adds, left out when GitHub could not be asked.
export type Moved = {
  head: string;
  moved: boolean;
  commits: string[];
  unpublished?: string[];
  onGithub?: number;
};
// Which of the commits asked about are in the sandbox's commit.
export type Contained = { commits: string[] };
// The checkout's commit and its uncommitted changes (git status --short), empty when it has none.
export type Status = { head: string; changes: string };
// The PR as the Run object last read it from GitHub, for the watch: merged, and whether it
// conflicts with staging (null while GitHub computes it).
export type PrState = { merged: boolean; conflicts: boolean | null };
export type Verified = Record<string, never>;
export type Settled = { stashed: string[] };
export type Restored = Record<string, never>;
export type ReviewCheckout = { dir: string };
// `pushed` is false when the branch already had the commit.
export type Published = { url: string; pushed: boolean };
// The head of the merged PR, and what happened to the run's branch on GitHub: deleted (or already
// gone), kept with the reason, or a warning when the deletion failed.
export type Finished = {
  merged: string;
  branch: { state: "deleted" | "kept" | "warning"; message: string };
};
// How the watch after the PR ended: merged; edited (a builder turn the person typed changed
// files, `before` being the branch's commit before it); conflict (the PR now conflicts with
// staging, reported once); or resolve (the person answered resolve).
export type Watched = {
  outcome: "merged" | "edited" | "conflict" | "resolve";
  before?: string;
  // For a conflict: this watch had already seen GitHub call the PR mergeable.
  cleared?: boolean;
};
// GitHub's mergeable state of the PR, once it has computed one; unknown when it has not yet.
export type Mergeable = { state: "mergeable" | "conflicting" | "unknown" };
// Staging as GitHub has it, brought into the run's branch without committing. up-to-date: the
// branch already holds it. clean: merged, waiting to be committed. conflicted: `files` hold
// conflict markers.
export type BroughtIn = {
  state: "up-to-date" | "clean" | "conflicted";
  base: string;
  files: string[];
};
// The conflicted files that still hold conflict markers.
export type Markers = { files: string[] };
// How many turns the person typed in the builder tab.
export type PersonTurns = { count: number };
// What the person asked for during the run, with the time they asked.
export type PersonRequest = { at: string; text: string };
export type Requests = { requests: PersonRequest[] };
export type Started = { started: string };
// ctrl run ask's request: queued as the builder's next turn, or why the builder cannot take it.
export type Asked = { asked: string } | { busy: string };
// A finished task's exit and the end of its output, or of the agent's last message. An agent
// turn adds its session, a review its verdict file's contents (null when it wrote none), and a
// Codex turn the login Codex may have refreshed.
// What a task cost the sandbox container, and what an agent turn used, from or-agent's result.json;
// left out when it could not be read. input_tokens counts what is not cached.
export type TaskUsage = { cpu_seconds?: number; memory_peak_bytes?: number };
export type TurnUsage = {
  model?: string;
  input_tokens?: number;
  output_tokens?: number;
  cache_read_tokens?: number;
  cache_write_tokens?: number;
  duration_ms?: number;
};
export type TaskState =
  | { done: false }
  | ({
      done: true;
      exit: number;
      tail: string;
      session?: string;
      verdict?: string | null;
      codexLogin?: string;
    } & TaskUsage &
      TurnUsage);

// The runner writes the review's minor findings between these markers in the PR body, so a
// republish replaces only that section and leaves the rest of the description as the person left it.
export const stepsStart = "<!-- or:steps:start -->";
export const stepsEnd = "<!-- or:steps:end -->";
export const minorStart = "<!-- or:minor-findings:start -->";
export const minorEnd = "<!-- or:minor-findings:end -->";
