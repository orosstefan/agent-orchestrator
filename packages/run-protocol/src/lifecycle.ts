// A run's lifecycle: its statuses, the prompt a paused run waits on, and the answers a prompt
// takes. The workflow reports prompts, the Run object stores and checks answers against them, and
// ctrl shows them in the run tab, all from these rules.
import type { Preview } from "./contract.ts";

export const statuses = [
  "preparing",
  "building",
  "awaiting_ui_review",
  "verifying",
  "in_code_review",
  "awaiting_decision",
  "awaiting_recovery",
  "publishing",
  // A run dispatched with --no-publish ends here once its review passes: nothing is pushed.
  "reviewed",
  "pr_open",
  "pr_merged",
  "failed",
  "abandoned",
  "closed",
] as const;
export type RunStatus = (typeof statuses)[number];

// Nothing more happens to an ended run.
export const isEnded = (status: RunStatus) =>
  status === "failed" || status === "abandoned" || status === "reviewed" || status === "closed";

// Finishing a run verifies its merged PR and removes its sandbox, so it needs a publication
// attempt, and a run that waits: at the PR, after the merge, or at any gate (decision, recovery,
// or UI preview).
export const canFinish = (status: RunStatus, publishAttempted: boolean) =>
  publishAttempted &&
  (status === "pr_open" ||
    status === "pr_merged" ||
    status === "awaiting_recovery" ||
    status === "awaiting_decision" ||
    status === "awaiting_ui_review");

// What a person can answer. accept and abandon say what they would do.
export type Offer =
  | { verb: "approve" }
  | { verb: "retry"; text: "required" | "optional" }
  | { verb: "accept"; effect: string }
  | { verb: "abandon"; effect: string }
  | { verb: "resolve" }
  | { verb: "finish" };
export type Verb = Offer["verb"];

// What a paused run waits for. The gate is the event that opened it: an answer names it, so an
// answer meant for an earlier prompt cannot land on this one. Any later event closes the prompt.
export type Prompt = {
  gate: number;
  kind: "preview" | "decision" | "recovery" | "pr";
  answers: Offer[];
};
export type PromptSpec = Omit<Prompt, "gate">;

// The prompts the workflow reports. Changes at a preview are asked for in the builder tab, so a
// preview takes only approve. At the PR, the run waits for the builder tab or the merge; finish
// is added where the run can finish.
export const prompts = {
  preview: (): PromptSpec => ({ kind: "preview", answers: [{ verb: "approve" }] }),
  decision: ({ accept, abandon }: { accept?: string; abandon: string }): PromptSpec => ({
    kind: "decision",
    answers: [
      { verb: "retry", text: "required" },
      ...(accept ? [{ verb: "accept" as const, effect: accept }] : []),
      { verb: "abandon", effect: abandon },
    ],
  }),
  recovery: (): PromptSpec => ({
    kind: "recovery",
    answers: [{ verb: "retry", text: "optional" }],
  }),
  // The builder committed, merged, or pushed on its own during a turn: the run stopped before
  // checking or publishing it.
  committed: ({ accept, abandon }: { accept: string; abandon: string }): PromptSpec => ({
    kind: "recovery",
    answers: [
      { verb: "retry", text: "optional" },
      { verb: "accept", effect: accept },
      { verb: "abandon", effect: abandon },
    ],
  }),
  // `conflicted`: the PR now conflicts with staging, and resolve starts the resolver on it.
  pr: ({ conflicted = false }: { conflicted?: boolean } = {}): PromptSpec => ({
    kind: "pr",
    answers: conflicted ? [{ verb: "resolve" }] : [],
  }),
};

// The prompt a run shows: the one its latest event opened, with finish where the run can finish.
export const openPrompt = (prompt: Prompt | null, finishable: boolean): Prompt | null =>
  prompt && finishable && !prompt.answers.some((offer) => offer.verb === "finish")
    ? { ...prompt, answers: [...prompt.answers, { verb: "finish" }] }
    : prompt;

// One line in a run's log, shown in its run tab. The event that pauses the run carries its prompt.
export type RunEvent = {
  seq: number;
  at: string;
  status: RunStatus;
  message: string;
  prompt?: PromptSpec;
};

// The Workflow events answers become, and their payloads.
export const eventTypes = {
  preview: "preview-decision",
  decision: "decision",
  recovery: "recovery",
} as const;
export type PreviewDecision = { action: "approve" };
export type Decision =
  | { action: "retry"; text: string }
  | { action: "accept" }
  | { action: "abandon" };
export type Recovery = { action: "retry"; text?: string };
// The answer to a recovery gate that offers accept and abandon too: the builder committed itself.
export type CommitGate = Recovery | { action: "accept" | "abandon" };
export type AnswerEvent =
  | { type: typeof eventTypes.preview; payload: PreviewDecision }
  | { type: typeof eventTypes.decision; payload: Decision }
  | { type: typeof eventTypes.recovery; payload: CommitGate };

export type Answer = { gate: number; verb: Verb; text?: string };

const listed = (verbs: string[]) =>
  verbs.length < 3 ? verbs.join(" or ") : `${verbs.slice(0, -1).join(", ")}, or ${verbs.at(-1)}`;

// Checks an answer against the open prompt. A workflow answer becomes its event; finish is left
// to the caller, which verifies the merge and removes the run; so is resolve, which the runner
// hands to the PR watch instead of the workflow. `answered` is the gate a previous
// answer already took.
export const checkAnswer = (
  prompt: Prompt | null,
  value: unknown,
  answered?: number,
):
  | { event: AnswerEvent }
  | { finish: true }
  | { resolve: true }
  | { refusal: string; status: 400 | 409 } => {
  const answer = (value ?? {}) as Partial<Answer>;
  if (
    typeof value !== "object" ||
    typeof answer.gate !== "number" ||
    typeof answer.verb !== "string"
  ) {
    return { refusal: "An answer is a JSON object with gate and verb.", status: 400 };
  }
  if (!prompt) return { refusal: "The run is not waiting for an answer.", status: 409 };
  if (answer.gate !== prompt.gate) {
    return { refusal: "The run already moved on from this prompt.", status: 409 };
  }
  if (answered === prompt.gate)
    return { refusal: "This prompt was already answered.", status: 409 };
  const offer = prompt.answers.find((candidate) => candidate.verb === answer.verb);
  if (!offer) {
    const verbs = prompt.answers.map((candidate) => candidate.verb);
    return {
      refusal: `${answer.verb} is not an answer here. Answer ${listed(verbs)}.`,
      status: 400,
    };
  }
  const text = typeof answer.text === "string" ? answer.text.trim() : "";
  switch (offer.verb) {
    case "finish":
      return { finish: true };
    case "resolve":
      return { resolve: true };
    case "approve":
      return { event: { type: eventTypes.preview, payload: { action: "approve" } } };
    case "accept":
    case "abandon":
      if (prompt.kind === "recovery") {
        return { event: { type: eventTypes.recovery, payload: { action: offer.verb } } };
      }
      return { event: { type: eventTypes.decision, payload: { action: offer.verb } } };
    case "retry":
      if (offer.text === "required" && !text) {
        return { refusal: "retry needs guidance for the builder.", status: 400 };
      }
      return prompt.kind === "recovery"
        ? {
            event: {
              type: eventTypes.recovery,
              payload: text ? { action: "retry", text } : { action: "retry" },
            },
          }
        : {
            event: { type: eventTypes.decision, payload: { action: "retry", text } },
          };
  }
};

// A run as ctrl and the run tab see it.
export type RunView = {
  runId: string;
  project: string;
  issue: string;
  title: string;
  builder: string;
  reviewer: string;
  resolver: string;
  status: RunStatus;
  events: RunEvent[];
  // What the run waits for now, or null while it works or once it ended.
  prompt: Prompt | null;
  canFinish: boolean;
  // The sandbox's Docker container.
  container: string;
  // Where the person watches a UI run's browser, on the runner's sockets.
  // Null for a device-preview run, which has no browser.
  viewer: string | null;
  // The recipe's device preview, for a run whose job has one.
  preview?: Preview;
};

// What POST /runs/:id/close and /finish answer. Finishing a run whose PR merged also says what
// became of the run's branch on GitHub (deleted, kept and why, or a deletion warning); a stop
// or forced close never does.
export type CloseResult = { destroyed: boolean; branch?: string };
