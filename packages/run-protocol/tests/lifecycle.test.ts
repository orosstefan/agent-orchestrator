import { describe, expect, it } from "vitest";
import {
  canFinish,
  checkAnswer,
  isEnded,
  openPrompt,
  prompts,
  statuses,
  type Prompt,
} from "@orchestrator/run-protocol";

const at = (gate: number, prompt: Omit<Prompt, "gate">): Prompt => ({ gate, ...prompt });

describe("statuses", () => {
  it("ends a run only at reviewed, failed, abandoned, and closed", () => {
    expect(statuses.filter(isEnded)).toEqual(["reviewed", "failed", "abandoned", "closed"]);
  });

  it("lets a run finish after it attempted publication, at the PR or at any gate", () => {
    expect(statuses.filter((status) => canFinish(status, true))).toEqual([
      "awaiting_ui_review",
      "awaiting_decision",
      "awaiting_recovery",
      "pr_open",
      "pr_merged",
    ]);
    expect(statuses.filter((status) => canFinish(status, false))).toEqual([]);
  });
});

describe("prompts", () => {
  it("asks for guidance at a decision and offers accept only with its effect", () => {
    expect(prompts.decision({ abandon: "ends the run without a PR" })).toEqual({
      kind: "decision",
      answers: [
        { verb: "retry", text: "required" },
        { verb: "abandon", effect: "ends the run without a PR" },
      ],
    });
    expect(
      prompts.decision({ accept: "opens the PR with these findings", abandon: "ends the run" })
        .answers,
    ).toEqual([
      { verb: "retry", text: "required" },
      { verb: "accept", effect: "opens the PR with these findings" },
      { verb: "abandon", effect: "ends the run" },
    ]);
  });

  it("takes approve at a preview and an optional guidance at recovery", () => {
    expect(prompts.preview()).toEqual({ kind: "preview", answers: [{ verb: "approve" }] });
    expect(prompts.recovery()).toEqual({
      kind: "recovery",
      answers: [{ verb: "retry", text: "optional" }],
    });
    expect(prompts.pr()).toEqual({ kind: "pr", answers: [] });
  });

  it("adds finish to the open prompt where the run can finish", () => {
    const recovery = at(4, prompts.recovery());
    expect(openPrompt(recovery, true)!.answers).toEqual([
      { verb: "retry", text: "optional" },
      { verb: "finish" },
    ]);
    expect(openPrompt(recovery, false)).toEqual(recovery);
    expect(openPrompt(null, true)).toBeNull();
  });
});

describe("checkAnswer", () => {
  const decision = at(7, prompts.decision({ accept: "goes on", abandon: "ends the run" }));

  it.each([
    [
      { gate: 7, verb: "retry", text: "Use local time." },
      "decision",
      { action: "retry", text: "Use local time." },
    ],
    [{ gate: 7, verb: "accept" }, "decision", { action: "accept" }],
    [{ gate: 7, verb: "abandon" }, "decision", { action: "abandon" }],
  ])("turns %j into the workflow's event", (answer, type, payload) => {
    expect(checkAnswer(decision, answer)).toEqual({ event: { type, payload } });
  });

  it("maps a preview approval and a recovery retry, with or without guidance", () => {
    expect(checkAnswer(at(2, prompts.preview()), { gate: 2, verb: "approve" })).toEqual({
      event: { type: "preview-decision", payload: { action: "approve" } },
    });
    expect(checkAnswer(at(3, prompts.recovery()), { gate: 3, verb: "retry" })).toEqual({
      event: { type: "recovery", payload: { action: "retry" } },
    });
    expect(
      checkAnswer(at(3, prompts.recovery()), { gate: 3, verb: "retry", text: "Docker is back." }),
    ).toEqual({
      event: { type: "recovery", payload: { action: "retry", text: "Docker is back." } },
    });
  });

  it("offers resolve at the PR prompt only while the PR conflicts, and leaves it to the runner", () => {
    expect(prompts.pr({ conflicted: true })).toEqual({
      kind: "pr",
      answers: [{ verb: "resolve" }],
    });
    const conflicted = openPrompt(at(9, prompts.pr({ conflicted: true })), true);
    expect(conflicted!.answers.map((offer) => offer.verb)).toEqual(["resolve", "finish"]);
    expect(checkAnswer(conflicted, { gate: 9, verb: "resolve" })).toEqual({ resolve: true });
    expect(
      checkAnswer(openPrompt(at(9, prompts.pr()), true), { gate: 9, verb: "resolve" }),
    ).toEqual({
      refusal: "resolve is not an answer here. Answer finish.",
      status: 400,
    });
  });

  it("leaves finish to the caller", () => {
    expect(checkAnswer(openPrompt(at(9, prompts.pr()), true), { gate: 9, verb: "finish" })).toEqual(
      { finish: true },
    );
  });

  it.each([
    [
      "no prompt is open",
      null,
      { gate: 7, verb: "accept" },
      409,
      "The run is not waiting for an answer.",
    ],
    [
      "the gate is an earlier prompt's",
      decision,
      { gate: 5, verb: "accept" },
      409,
      "The run already moved on from this prompt.",
    ],
    [
      "the verb is not offered",
      at(1, prompts.decision({ abandon: "ends the run" })),
      { gate: 1, verb: "accept" },
      400,
      "accept is not an answer here. Answer retry or abandon.",
    ],
    [
      "finish is not offered",
      decision,
      { gate: 7, verb: "finish" },
      400,
      "finish is not an answer here. Answer retry, accept, or abandon.",
    ],
    [
      "required guidance is missing",
      decision,
      { gate: 7, verb: "retry", text: " " },
      400,
      "retry needs guidance for the builder.",
    ],
    [
      "the answer is not an object",
      decision,
      "accept",
      400,
      "An answer is a JSON object with gate and verb.",
    ],
    [
      "the gate is missing",
      decision,
      { verb: "accept" },
      400,
      "An answer is a JSON object with gate and verb.",
    ],
  ])("refuses an answer when %s", (_, prompt, answer, status, refusal) => {
    expect(checkAnswer(prompt, answer)).toEqual({ refusal, status });
  });

  it("refuses a second answer to a prompt already answered", () => {
    expect(checkAnswer(decision, { gate: 7, verb: "accept" }, 7)).toEqual({
      refusal: "This prompt was already answered.",
      status: 409,
    });
  });
});
