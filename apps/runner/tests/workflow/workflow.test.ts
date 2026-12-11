import { describe, expect, it } from "vitest";
import { prUrl, runWorkflow, type Answer } from "./fake.ts";
import { autoRetryDelays } from "../../src/workflow.ts";

const blocking = (summary: string) => ({
  verdict: "changes",
  findings: [{ severity: "blocking", file: "src/app.ts", summary, scenario: "It fails." }],
});
const answer = (verb: string, text?: string): Answer => (text ? { verb, text } : { verb });
// The first automatic retry, as the recovery gate shows it.
const first = " — retrying in 10 s (attempt 1 of up to 30 minutes).";

describe("a run in-process", () => {
  it("builds, checks, reviews, opens the PR, and ends at the merge", async () => {
    const run = await runWorkflow();
    expect(run.statuses).toEqual([
      "building",
      "building",
      "verifying",
      "in_code_review",
      "publishing",
      "pr_open",
      "pr_merged",
    ]);
    expect(run.tasks.map((task) => task.name)).toEqual([
      "build-1",
      "check-1",
      "review-1",
      "edits-1",
    ]);
    expect(run.published).toEqual([
      {
        commit: "c".repeat(39) + "1",
        steps: ["Builder turn 1 (claude)", "Check passed", "Review 1 (codex): passed"],
        expectedUrl: undefined,
      },
    ]);
    expect(run.reports.at(-1)!.message).toContain(`PR ${prUrl} has merged`);
    // The run waits at the PR and after the merge only to be finished.
    expect(run.reports.slice(-2).map((report) => report.prompt)).toEqual([
      { kind: "pr", answers: [] },
      { kind: "pr", answers: [] },
    ]);
    expect(run.state).toBe("ended");
  });

  it("with publish false ends as reviewed after a passing review, publishing nothing", async () => {
    const run = await runWorkflow({ job: { publish: false } });
    expect(run.statuses).toEqual([
      "building",
      "building",
      "verifying",
      "in_code_review",
      "reviewed",
    ]);
    expect(run.tasks.map((task) => task.name)).toEqual(["build-1", "check-1", "review-1"]);
    expect(run.published).toEqual([]);
    expect(run.reports.at(-1)!.message).toBe(
      "Reviewed ccccccc; not published (--no-publish). Close it with ctrl close.",
    );
    expect(run.state).toBe("ended");
  });

  it("with publish false, accept at a blocking review ends as reviewed instead of opening a PR", async () => {
    const run = await runWorkflow({
      job: { publish: false, repairs: 0 },
      verdicts: { "review-1": blocking("Times are in UTC.") },
      answers: [answer("accept")],
    });
    const decision = run.reports.find((report) => report.status === "awaiting_decision")!;
    expect(decision.prompt?.answers).toContainEqual({
      verb: "accept",
      effect: "ends the run as reviewed with these findings",
    });
    expect(run.statuses.at(-1)).toBe("reviewed");
    expect(run.published).toEqual([]);
    expect(run.unusedAnswers).toEqual([]);
  });

  it("says which files the check wrote, stashed so the candidate stays as checked", async () => {
    const files = ["feature.txt", "report.txt", "a", "b", "c", "d"];
    const run = await runWorkflow({ stashed: files });
    expect(run.reports.map((report) => report.message)).toContainEqual(
      `The check wrote 6 file(s), saved in git stash so ${"c".repeat(7)} stays as checked: feature.txt, report.txt, a, b, c, …`,
    );
    expect(run.statuses.at(-1)).toBe("pr_merged");
  });

  it("installs first when the job has an install command, and pauses when it fails", async () => {
    const run = await runWorkflow({
      job: { install: "pnpm install" },
      tasks: { install: { exit: 1 } },
      answers: [answer("retry")],
    });
    expect(run.tasks.slice(0, 3).map((task) => task.name)).toEqual([
      "install",
      "install-retry-1",
      "build-1",
    ]);
    expect(run.reports[1]).toEqual({
      status: "awaiting_recovery",
      message: `install paused: Install failed (exit 1). See the checks tab.${first}`,
      prompt: { kind: "recovery", answers: [{ verb: "retry", text: "optional" }] },
    });
    expect(run.reports[2]).toEqual({ status: "building", message: "Retrying install." });
    expect(run.statuses).toContain("pr_open");
  });

  it("retries a failed operation with the person's guidance", async () => {
    const run = await runWorkflow({
      failOnce: { prepare: "The sandbox did not start." },
      answers: [answer("retry", "Docker is back.")],
    });
    expect(run.reports.slice(0, 3)).toEqual([
      {
        status: "awaiting_recovery",
        message: `prepare paused: The sandbox did not start.${first}`,
        prompt: { kind: "recovery", answers: [{ verb: "retry", text: "optional" }] },
      },
      { status: "preparing", message: "Retrying prepare. Guidance: Docker is back." },
      { status: "building", message: "Sandbox ready on branch chore/td-01-show-completion-time" },
    ]);
    const work = run.steps.filter((name) => !name.startsWith("span ") && name !== "run span");
    expect(work.slice(0, 3)).toEqual(["prepare", "report 1", "recover prepare 0"]);
    expect(run.steps).toContain("prepare-retry-1");
  });

  it("pauses a review that wrote no verdict, and a retry reviews again under a new name", async () => {
    const run = await runWorkflow({
      verdicts: { "review-1": null },
      answers: [answer("retry")],
    });
    expect(run.reports.map((report) => report.message)).toContain(
      `review-1 paused: The reviewer finished without writing its verdict file. See the reviewer tab.${first}`,
    );
    const reviews = run.tasks.filter((task) => task.log === "reviewer");
    expect(reviews.map(({ name, verdict, fresh }) => ({ name, verdict, fresh }))).toEqual([
      { name: "review-1", verdict: true, fresh: true },
      { name: "review-1-retry-1", verdict: true, fresh: true },
    ]);
    expect(run.statuses.at(-1)).toBe("pr_merged");
  });

  describe("automatic retries", () => {
    it("wait from 10 s, doubling, at most 5 minutes apart, for up to 30 minutes", () => {
      expect(autoRetryDelays).toEqual([10, 20, 40, 80, 160, 300, 300, 300, 300]);
      expect(autoRetryDelays.reduce((a, b) => a + b)).toBeLessThanOrEqual(1800);
    });

    it("retry a failed operation on their own, showing each attempt, and trace each retry", async () => {
      const run = await runWorkflow({
        failTimes: { publish: { message: "github.com is unreachable", times: 3 } },
      });
      expect(run.waited).toEqual(["10 seconds", "20 seconds", "40 seconds"]);
      const messages = run.reports.map((report) => report.message);
      expect(messages).toContain(
        "publish 1 paused: github.com is unreachable — retrying in 40 s (attempt 3 of up to 30 minutes).",
      );
      expect(messages).toContain("publish 1 succeeded on an automatic retry.");
      expect(run.published).toHaveLength(1);
      expect(run.statuses.at(-1)).toBe("pr_merged");
      const retries = run.spans.filter((span) => span.name === "automatic retry");
      expect(
        retries.map((span) => ({
          attempt: span.attributes["or.retry.attempt"],
          delay: span.attributes["or.retry.delay_s"],
          error: span.error,
        })),
      ).toEqual([
        { attempt: 1, delay: 10, error: "github.com is unreachable" },
        { attempt: 2, delay: 20, error: "github.com is unreachable" },
        { attempt: 3, delay: 40, error: undefined },
      ]);
      const pause = run.spans.find((span) => span.name === "recovery")!;
      expect(retries.every((span) => span.parent === pause.id)).toBe(true);
      expect(pause.attributes["or.answer"]).toBe("automatic retry");
    });

    it("stop when the person answers, whose retry goes on as before", async () => {
      const run = await runWorkflow({
        failTimes: { prepare: { message: "The sandbox did not start.", times: 1 } },
        answers: [answer("retry", "Docker is back.")],
      });
      expect(run.waited).toEqual([]);
      expect(run.spans.filter((span) => span.name === "automatic retry")).toEqual([]);
      expect(run.reports[1]).toEqual({
        status: "preparing",
        message: "Retrying prepare. Guidance: Docker is back.",
      });
    });

    it("end after 30 minutes, and the gate then waits for the person", async () => {
      const run = await runWorkflow({
        failTimes: { prepare: { message: "The sandbox did not start.", times: 100 } },
      });
      expect(run.waited).toEqual(autoRetryDelays.map((delay) => `${delay} seconds`));
      expect(run.state).toBe("waiting");
      expect(run.reports.at(-1)).toMatchObject({
        status: "awaiting_recovery",
        message:
          "prepare paused: The sandbox did not start. — automatic retries stopped after 30 minutes; answer retry once the cause is fixed.",
      });
    });

    it("never retry an error retrying cannot fix", async () => {
      const run = await runWorkflow({
        failTimes: {
          publish: { message: "This run cannot continue: workerd restarted.", times: 1 },
        },
      });
      expect(run.waited).toEqual([]);
      expect(run.statuses.at(-1)).toBe("failed");
    });
  });

  it("fails the run on an error retrying cannot fix", async () => {
    const run = await runWorkflow({
      failOnce: { prepare: "This run cannot continue: workerd restarted." },
    });
    expect(run.state).toBe("ended");
    expect(run.reports).toEqual([
      { status: "failed", message: "This run cannot continue: workerd restarted." },
    ]);
  });

  it("repairs a failed check with its output, then goes on", async () => {
    const run = await runWorkflow({
      tasks: { "check-1": { exit: 1, tail: "1 test failed" } },
    });
    expect(run.tasks.map((task) => task.name).slice(0, 4)).toEqual([
      "build-1",
      "check-1",
      "build-2",
      "check-2",
    ]);
    expect(run.tasks[2].prompt).toContain("1 test failed");
    expect(run.reports).toContainEqual({
      status: "building",
      message: `Check failed on ccccccc, repair 1 of 1`,
    });
    expect(run.statuses).toContain("pr_open");
  });

  it("shares one repair budget between failed checks and blocking reviews", async () => {
    const run = await runWorkflow({
      job: { repairs: 3 },
      tasks: { "check-1": { exit: 1, tail: "a" } },
      verdicts: {
        "review-2": blocking("One."),
        "review-3": blocking("Two."),
        "review-4": blocking("Three."),
      },
      answers: [answer("abandon")],
    });
    const messages = run.reports.map((report) => report.message);
    expect(messages).toEqual(
      expect.arrayContaining([
        "Check failed on ccccccc, repair 1 of 3",
        "Review found 1 blocking issue(s) on ccccccc, repair 2 of 3",
        "Review found 1 blocking issue(s) on ccccccc, repair 3 of 3",
      ]),
    );
    expect(messages.filter((m) => m.includes("of 3"))).toHaveLength(3);
    expect(run.reports.filter((report) => report.status === "awaiting_decision")).toHaveLength(1);
    expect(run.tasks.filter((task) => task.name.startsWith("build"))).toHaveLength(4);
  });

  it("gives a retry from the decision gate a fresh repair budget", async () => {
    const run = await runWorkflow({
      job: { repairs: 1 },
      tasks: {
        "check-1": { exit: 1, tail: "a" },
        "check-2": { exit: 1, tail: "b" },
        "check-3": { exit: 1, tail: "c" },
      },
      answers: [answer("retry", "Try again."), answer("abandon")],
    });
    const messages = run.reports.map((report) => report.message);
    expect(messages.filter((m) => m.includes("repair 1 of 1"))).toHaveLength(2);
  });

  it("keeps the first review's minor notes when a re-review passes without any", async () => {
    const run = await runWorkflow({
      verdicts: {
        "review-1": {
          verdict: "changes",
          findings: [
            { severity: "blocking", file: "a.ts", summary: "Bug.", scenario: "It fails." },
            { severity: "minor", file: "b.ts", summary: "Naming." },
          ],
        },
        "review-2": { verdict: "pass", findings: [] },
      },
    });
    expect(run.minors).toEqual([["Naming."]]);
  });

  it("stops at the check gate once the budget is spent", async () => {
    const run = await runWorkflow({
      job: { repairs: 1 },
      tasks: { "check-1": { exit: 1, tail: "a" }, "check-2": { exit: 1, tail: "b" } },
      answers: [answer("abandon")],
    });
    expect(run.reports.map((report) => report.message)).toContain(
      "Check failed on ccccccc with no repairs left.",
    );
  });

  it("resets the repair count when a round of changes starts after the PR", async () => {
    const run = await runWorkflow({
      job: { repairs: 1 },
      tasks: { "edits-1": { changes: true }, "check-3": { exit: 1, tail: "c" } },
      verdicts: { "review-1": blocking("One.") },
    });
    const messages = run.reports.map((report) => report.message);
    expect(messages.filter((m) => m.includes("repair 1 of 1"))).toHaveLength(2);
    expect(run.reports.some((report) => report.status === "awaiting_decision")).toBe(false);
  });

  it("with repairs 0 stops at the first failed check and the first blocking review", async () => {
    const run = await runWorkflow({
      job: { repairs: 0 },
      tasks: { "check-1": { exit: 1, tail: "a" } },
      verdicts: { "review-1": blocking("One.") },
      answers: [answer("accept"), answer("accept")],
    });
    const decisions = run.reports.filter((report) => report.status === "awaiting_decision");
    expect(decisions.map((report) => report.message)).toEqual([
      "Check failed on ccccccc with no repairs left.",
      "Review still blocks ccccccc: One.",
    ]);
    expect(run.tasks.filter((task) => task.name.startsWith("build"))).toHaveLength(1);
  });

  it("sends review findings to the builder, then asks; retry carries guidance, accept publishes", async () => {
    const run = await runWorkflow({
      verdicts: {
        "review-1": blocking("Times are in UTC."),
        "review-2": blocking("Times are still in UTC."),
        "review-3": blocking("Seconds are shown."),
      },
      answers: [answer("retry", "Use the browser's time zone.")],
    });
    const names = run.tasks.map((task) => task.name);
    expect(names.slice(0, 9)).toEqual([
      "build-1",
      "check-1",
      "review-1",
      "build-2",
      "check-2",
      "review-2",
      "build-3",
      "check-3",
      "review-3",
    ]);
    expect(run.tasks[3].prompt).toContain("Times are in UTC.");
    expect(run.tasks[6].prompt).toContain("Use the browser's time zone.");
    expect(run.tasks[6].prompt).toContain("Times are still in UTC.");
    const decisions = run.reports.filter((report) => report.status === "awaiting_decision");
    expect(decisions.map((report) => report.message)).toEqual([
      "Review still blocks ccccccc: Times are still in UTC.",
    ]);
    expect(run.reports.map((report) => report.message)).toContain(
      "Review found 1 blocking issue(s) on ccccccc, repair 1 of 1",
    );
    expect(decisions[0].prompt).toEqual({
      kind: "decision",
      answers: [
        { verb: "retry", text: "required" },
        { verb: "accept", effect: "opens the PR with these findings" },
        { verb: "abandon", effect: "ends the run without a PR" },
      ],
    });
    expect(run.published).toHaveLength(1);
    expect(run.statuses).toContain("pr_open");
    expect(run.unusedAnswers).toEqual([]);
  });

  it("asks when the builder changes nothing, refuses accept there, and abandon ends the run", async () => {
    const run = await runWorkflow({
      tasks: { "build-1": { changes: false, tail: "Nothing to do." } },
      answers: [answer("accept"), answer("abandon")],
    });
    expect(run.reports.at(-2)).toEqual({
      status: "awaiting_decision",
      message: "The builder made no changes: Nothing to do.",
      prompt: {
        kind: "decision",
        answers: [
          { verb: "retry", text: "required" },
          { verb: "abandon", effect: "ends the run without a PR" },
        ],
      },
    });
    expect(run.refused).toEqual([
      {
        answer: { verb: "accept" },
        refusal: "accept is not an answer here. Answer retry or abandon.",
      },
    ]);
    expect(run.reports.at(-1)).toEqual({
      status: "abandoned",
      message: "Abandoned. The sandbox stays until ctrl close.",
    });
    expect(run.state).toBe("ended");
  });

  it("waits at a UI preview and commits what the builder changed before approval", async () => {
    const run = await runWorkflow({
      job: { ui: true, dev: { command: "pnpm dev" } },
      answers: [answer("approve")],
    });
    expect(run.statuses.slice(0, 4)).toEqual([
      "building",
      "building",
      "awaiting_ui_review",
      "verifying",
    ]);
    expect(run.steps).toContain("preview 1");
    expect(run.steps).toContain("approve 1");
    expect(run.reports[2].prompt).toEqual({ kind: "preview", answers: [{ verb: "approve" }] });
    expect(run.statuses).toContain("pr_open");
    expect(run.published[0].steps).toEqual([
      "Builder turn 1 (claude)",
      "Preview approved",
      "Check passed",
      "Review 1 (codex): passed",
    ]);
  });

  it("takes builder changes after the PR through the check and review to the same PR", async () => {
    const run = await runWorkflow({
      tasks: { "edits-1": { changes: true } },
    });
    const names = run.tasks.map((task) => task.name);
    expect(names).toEqual([
      "build-1",
      "check-1",
      "review-1",
      "edits-1",
      "check-2",
      "review-2",
      "edits-2",
    ]);
    expect(run.published.map(({ commit, expectedUrl }) => ({ commit, expectedUrl }))).toEqual([
      { commit: "c".repeat(39) + "1", expectedUrl: undefined },
      { commit: "c".repeat(39) + "2", expectedUrl: prUrl },
    ]);
    expect(run.published[1].steps.slice(3)).toEqual([
      "Builder changes after the PR opened (claude)",
      "Check passed",
      "Review 2 (codex): passed",
    ]);
    expect(run.statuses.at(-1)).toBe("pr_merged");
  });

  it("abandoning a round after the PR resets the checkout to the published commit", async () => {
    const run = await runWorkflow({
      tasks: {
        "edits-1": { changes: true },
        "check-2": { exit: 1, tail: "lint failed" },
        "check-3": { exit: 1, tail: "lint failed again" },
      },
      answers: [answer("abandon")],
    });
    const published = "c".repeat(39) + "1";
    expect(run.restored).toEqual([published]);
    const decisionReport = run.reports.find((report) => report.status === "awaiting_decision")!;
    expect(decisionReport.prompt!.answers.at(-1)).toEqual({
      verb: "abandon",
      effect: "discards this round and resets the sandbox to the last published PR revision",
    });
    expect(run.statuses.slice(-2)).toEqual(["pr_open", "pr_merged"]);
    expect(run.published).toHaveLength(1);
  });

  it("records a retry's guidance, and none when a retry has none", async () => {
    const run = await runWorkflow({
      failOnce: { prepare: "The sandbox did not start.", commit: "Disk full." },
      answers: [answer("retry"), answer("retry", "Try again with less.")],
    });
    expect(run.guidance).toEqual(["Try again with less."]);
  });

  it("gives the reviewer the person's requests", async () => {
    const run = await runWorkflow({
      typed: [{ at: "2026-12-03T16:00:00Z", text: "Make it blue" }],
    });
    expect(run.tasks.find((task) => task.name === "review-1")!.prompt).toContain(
      "2026-12-03T16:00:00Z: Make it blue",
    );
  });

  it("records the run, its operations, tasks, and pauses as spans, each step name once", async () => {
    const run = await runWorkflow({
      failOnce: { prepare: "The sandbox did not start." },
      tasks: { "check-1": { exit: 1, tail: "lint failed" } },
      answers: [answer("retry", "Docker is back."), answer("retry", "fix the lint")],
      job: { repairs: 0 },
    });
    const names = run.spans.map((span) => span.name);
    expect(names.slice(0, 4)).toEqual(["run #1", "prepare", "recovery", "prepare"]);
    expect(names).toEqual(
      expect.arrayContaining(["build 1", "builder turn 1", "check 1", "decision"]),
    );
    const recovery = run.spans.find((span) => span.name === "recovery")!;
    expect(recovery.error).toBe("prepare paused: The sandbox did not start.");
    expect(recovery.attributes).toMatchObject({
      "or.answer": "retry",
      "or.guidance": "Docker is back.",
    });
    const check = run.spans.find((span) => span.name === "check 1")!;
    expect(check.error).toBe("pnpm check exited 1");
    expect(run.spans.find((span) => span.name === "decision")!.attributes).toMatchObject({
      "or.answer": "retry",
      "or.guidance": "fix the lint",
    });
  });

  describe("a builder that commits on its own", () => {
    const oneCommit = "d".repeat(39) + "1";

    it("stops the first turn at a recovery gate, and abandon resets to the starting commit", async () => {
      const run = await runWorkflow({
        tasks: { "build-1": { commits: 2 } },
        answers: [answer("abandon")],
      });
      expect(run.reports[2]).toMatchObject({
        status: "awaiting_recovery",
        message: `The builder committed on its own during builder turn 1: ${"b".repeat(7)}..${"d".repeat(7)} (2 commits). Nothing was checked, reviewed, or published.`,
      });
      expect(run.reports[2].prompt!.answers.map((offer) => offer.verb)).toEqual([
        "retry",
        "accept",
        "abandon",
      ]);
      expect(run.tasks.map((task) => task.name)).toEqual(["build-1"]);
      expect(run.restored).toEqual(["b".repeat(40)]);
      expect(run.statuses.at(-1)).toBe("abandoned");
    });

    it("accept sends the commits through the check and review", async () => {
      const run = await runWorkflow({
        tasks: { "build-1": { commits: 1, changes: false } },
        answers: [answer("accept")],
      });
      expect(run.tasks.map((task) => task.name)).toEqual([
        "build-1",
        "check-1",
        "review-1",
        "edits-1",
      ]);
      expect(run.published[0].commit).toBe(oneCommit);
      expect(run.restored).toEqual([]);
    });

    it("retry resets and gives the builder the guidance", async () => {
      const run = await runWorkflow({
        tasks: { "build-1": { commits: 1 } },
        answers: [answer("retry", "Leave committing to the runner.")],
      });
      expect(run.restored).toEqual(["b".repeat(40)]);
      expect(run.tasks[1].name).toBe("build-2");
      expect(run.tasks[1].prompt).toContain("Leave committing to the runner.");
      expect(run.guidance).toEqual(["Leave committing to the runner."]);
      expect(run.statuses).toContain("pr_open");
    });

    it("stops a turn typed after the PR opened, and says how many commits GitHub holds", async () => {
      const run = await runWorkflow({
        tasks: { "edits-1": { changes: true, commits: 1 } },
        onGithub: 1,
        answers: [answer("abandon")],
      });
      const published = "c".repeat(39) + "1";
      const gate = run.reports.find((report) => report.status === "awaiting_recovery")!;
      expect(gate.message).toBe(
        `The builder committed on its own during a builder turn after the PR opened: ${"c".repeat(7)}..${"d".repeat(7)} (1 commit). 1 of them is already on the PR on GitHub. Nothing was checked, reviewed, or published.`,
      );
      expect(run.tasks.map((task) => task.name)).toEqual([
        "build-1",
        "check-1",
        "review-1",
        "edits-1",
        "edits-2",
      ]);
      expect(run.restored).toEqual([published]);
      expect(run.reports.map((report) => report.message)).toContain(
        "The PR holds commits the runner did not publish and must be fixed by hand.",
      );
      expect(run.published).toHaveLength(1);
      expect(run.statuses.at(-1)).toBe("pr_merged");
    });

    it("stops a builder that committed and then failed before any generic retry", async () => {
      const run = await runWorkflow({
        tasks: { "build-1": { commits: 1, exit: 1, tail: "crashed" } },
        answers: [answer("abandon")],
      });
      expect(run.tasks.map((task) => task.name)).toEqual(["build-1"]);
      expect(run.reports.map((report) => report.message).join("\n")).not.toContain("paused");
      expect(run.reports.find((r) => r.status === "awaiting_recovery")!.message).toContain(
        "committed on its own during builder turn 1",
      );
    });

    it("stops a turn typed during the UI preview before committing its work", async () => {
      const run = await runWorkflow({
        job: { ui: true, dev: { command: "pnpm dev" } },
        previewCommits: 1,
        answers: [answer("approve"), answer("abandon")],
      });
      const gate = run.reports.find((report) => report.status === "awaiting_recovery")!;
      expect(gate.message).toContain("during a builder turn during the preview");
      expect(run.steps).not.toContain("approve 1");
      expect(run.tasks.map((task) => task.name)).toEqual(["build-1"]);
      expect(run.restored).toEqual(["b".repeat(40)]);
    });

    it("still says the builder made no changes when the branch did not move", async () => {
      const run = await runWorkflow({
        tasks: { "build-1": { changes: false, tail: "Nothing to do." } },
        answers: [answer("abandon")],
      });
      expect(run.reports.at(-2)!.message).toBe("The builder made no changes: Nothing to do.");
    });
  });

  describe("conflicts with staging", () => {
    const names = (run: Awaited<ReturnType<typeof runWorkflow>>) => run.tasks.map((t) => t.name);
    const resolverTurns = (run: Awaited<ReturnType<typeof runWorkflow>>) =>
      run.tasks.filter((task) => task.log === "resolver");
    const builderTurns = (run: Awaited<ReturnType<typeof runWorkflow>>) =>
      run.tasks.filter((task) => task.log === "builder");

    it("resolves a conflict found right after publish with no answer, and pushes to the same PR", async () => {
      const run = await runWorkflow({ mergeable: ["conflicting"] });
      expect(names(run)).toEqual([
        "build-1",
        "check-1",
        "review-1",
        "resolve-1-1",
        "check-resolve-1-1",
        "review-resolve-1-1",
        "edits-1",
      ]);
      expect(run.unusedAnswers).toEqual([]);
      expect(run.reports.map((report) => report.message)).toContain(
        "PR #7 conflicts with staging. Resolving it in the resolver tab.",
      );
      // A resolver turn of its own, in a new session, limited to the conflicted files; the
      // builder had only its first turn.
      expect(builderTurns(run).map((task) => task.name)).toEqual(["build-1"]);
      const [turn] = resolverTurns(run);
      expect(turn).toMatchObject({ fresh: true });
      expect(turn.prompt).toContain("- src/app.ts");
      expect(turn.prompt).toContain("Resolve only the conflicted files");
      expect(turn.prompt).toContain("Do not commit, merge, rebase, or push");
      expect(turn.prompt).toContain("chore/td-01-show-completion-time");
      expect(turn.prompt).toContain("staging");
      // The runner commits the resolution, the reviewer judges only the resolution.
      expect(run.committed.at(-1)).toContain("Merge staging into chore/td-01-show-completion-time");
      // Commits of agent changes name their agent: the builder's turn, the resolver's merge.
      expect(run.committedBy.at(-1)).toBe("claude");
      expect(run.committedBy[0]).toBe("claude");
      const review = run.tasks.find((task) => task.name === "review-resolve-1-1")!;
      expect(review).toMatchObject({ log: "reviewer", fresh: true, verdict: true });
      expect(review.prompt).toContain("This round is only a conflict resolution");
      // The resolution goes to the same PR, with its steps in the list.
      expect(run.published.map(({ expectedUrl }) => expectedUrl)).toEqual([undefined, prUrl]);
      expect(run.published[1].steps.slice(-4)).toEqual([
        "Resolver turn 1 (claude)",
        "Check passed on the resolution",
        "Review of the resolution (codex): passed",
        "Conflicts with staging resolved by claude, pushed to the same PR",
      ]);
      expect(run.statuses.at(-1)).toBe("pr_merged");
    });

    it("commits a clean merge itself and goes on to the check without a resolver turn", async () => {
      const run = await runWorkflow({ mergeable: ["conflicting"], bring: { state: "clean" } });
      expect(resolverTurns(run)).toEqual([]);
      expect(names(run)).toContain("check-resolve-1-0");
      expect(run.published).toHaveLength(2);
      // No agent changed anything in a clean merge, so its commit has no trailer.
      expect(run.committedBy.at(-1)).toBeUndefined();
    });

    it("leaves a PR that already holds staging alone", async () => {
      const run = await runWorkflow({ mergeable: ["conflicting"], bring: { state: "up-to-date" } });
      expect(names(run).filter((name) => name.includes("resolve"))).toEqual([]);
      expect(run.published).toHaveLength(1);
      expect(run.reports.map((report) => report.message)).toContain(
        "PR #7 already holds staging: nothing to resolve.",
      );
    });

    it("reports a conflict that appears while the PR is open and waits for resolve", async () => {
      const waiting = await runWorkflow({ tasks: { "edits-1": { conflict: true } } });
      const report = waiting.reports.find((r) => r.message.includes("now conflicts"))!;
      expect(report.message).toBe(
        "PR #7 now conflicts with staging. Answer resolve to resolve it.",
      );
      expect(report.prompt).toEqual({ kind: "pr", answers: [{ verb: "resolve" }] });
      // Nothing happens on its own: the next watch carries on, told the conflict is known.
      expect(resolverTurns(waiting)).toEqual([]);
      expect(waiting.tasks.find((task) => task.name === "edits-2")!.command).toContain(
        "--conflicting",
      );
      expect(waiting.published).toHaveLength(1);
    });

    it("resolves it once the person answers resolve", async () => {
      const run = await runWorkflow({
        tasks: { "edits-1": { conflict: true } },
        answers: [answer("resolve")],
      });
      expect(run.unusedAnswers).toEqual([]);
      expect(names(run)).toEqual([
        "build-1",
        "check-1",
        "review-1",
        "edits-1",
        "edits-2",
        "resolve-1-1",
        "check-resolve-1-1",
        "review-resolve-1-1",
        "edits-3",
      ]);
      expect(run.published.map(({ expectedUrl }) => expectedUrl)).toEqual([undefined, prUrl]);
      expect(builderTurns(run)).toHaveLength(1);
      // Back at the PR prompt without the offer, as the conflict is gone.
      expect(run.reports.filter((r) => r.status === "pr_open").at(-1)!.prompt).toEqual({
        kind: "pr",
        answers: [],
      });
      expect(run.statuses.at(-1)).toBe("pr_merged");
    });

    it("sends a blocking review back to the resolver, never the builder", async () => {
      const run = await runWorkflow({
        mergeable: ["conflicting"],
        verdicts: { "review-resolve-1-1": blocking("Lost the staging change in src/app.ts.") },
      });
      expect(names(run).filter((name) => name.includes("resolve"))).toEqual([
        "resolve-1-1",
        "check-resolve-1-1",
        "review-resolve-1-1",
        "resolve-1-2",
        "check-resolve-1-2",
        "review-resolve-1-2",
      ]);
      const [first, repair] = resolverTurns(run);
      expect(first.fresh).toBe(true);
      expect(repair.fresh).toBe(false);
      expect(repair.prompt).toContain("Lost the staging change in src/app.ts.");
      expect(repair.prompt).toContain("Do not commit, merge, rebase, or push");
      // The second review checks the fixes against the first one's findings.
      expect(run.tasks.find((task) => task.name === "review-resolve-1-2")!.prompt).toContain(
        "Lost the staging change in src/app.ts.",
      );
      expect(builderTurns(run)).toHaveLength(1);
      expect(run.published).toHaveLength(2);
    });

    it("stops a review that still blocks at a gate with retry and abandon, and abandon returns to the PR", async () => {
      const run = await runWorkflow({
        job: { repairs: 0 },
        mergeable: ["conflicting"],
        verdicts: { "review-resolve-1-1": blocking("Lost the staging change.") },
        answers: [answer("abandon")],
      });
      const gate = run.reports.find((r) => r.status === "awaiting_decision")!;
      expect(gate.message).toContain("Review still blocks the resolution");
      expect(gate.prompt!.answers.map((offer) => offer.verb)).toEqual(["retry", "abandon"]);
      // The sandbox goes back to the published commit, nothing more is published, and the PR
      // prompt offers resolve again, as the PR still conflicts.
      expect(run.restored).toEqual(["c".repeat(39) + "1"]);
      expect(run.published).toHaveLength(1);
      expect(builderTurns(run)).toHaveLength(1);
      const back = run.reports.filter((r) => r.status === "pr_open").at(-1)!;
      expect(back.prompt).toEqual({ kind: "pr", answers: [{ verb: "resolve" }] });
    });

    it("gives the resolver another turn with the guidance on retry", async () => {
      const run = await runWorkflow({
        job: { repairs: 0 },
        mergeable: ["conflicting"],
        verdicts: { "review-resolve-1-1": blocking("Lost the staging change.") },
        answers: [answer("retry", "Keep both versions of the heading.")],
      });
      expect(run.guidance).toEqual(["Keep both versions of the heading."]);
      const [, again] = resolverTurns(run);
      expect(again.prompt).toContain("Keep both versions of the heading.");
      expect(again.fresh).toBe(false);
      expect(run.published).toHaveLength(2);
    });

    it("sends leftover conflict markers back to the resolver before committing, then to a gate", async () => {
      const run = await runWorkflow({
        job: { repairs: 1 },
        mergeable: ["conflicting"],
        markers: [["src/app.ts"], ["src/app.ts"]],
        answers: [answer("abandon")],
      });
      expect(names(run).filter((name) => name.includes("resolve"))).toEqual([
        "resolve-1-1",
        "resolve-1-2",
      ]);
      expect(resolverTurns(run)[1].prompt).toContain("Conflict markers are still in src/app.ts");
      const gate = run.reports.find((r) => r.status === "awaiting_decision")!;
      expect(gate.message).toBe("Conflict markers are left in src/app.ts with no repairs left.");
      // Nothing was committed or checked.
      expect(run.committed.filter((message) => message.includes("Merge staging"))).toEqual([]);
      expect(names(run)).not.toContain("check-resolve-1-2");
      expect(run.restored).toEqual(["c".repeat(39) + "1"]);
    });

    it("sends a failed check back to the resolver", async () => {
      const run = await runWorkflow({
        mergeable: ["conflicting"],
        tasks: { "check-resolve-1-1": { exit: 1, tail: "types are broken" } },
      });
      expect(resolverTurns(run)[1].prompt).toContain("types are broken");
      expect(builderTurns(run)).toHaveLength(1);
      expect(run.published).toHaveLength(2);
    });

    it("holds the builder's CLI during a resolution and releases it after", async () => {
      const run = await runWorkflow({ mergeable: ["conflicting"] });
      expect(run.held).toEqual(["hold", "release"]);
    });

    it("checks the PR again after the resolution's push, and resolves a new conflict at once", async () => {
      const run = await runWorkflow({ mergeable: ["conflicting", "conflicting"] });
      expect(names(run).filter((name) => name.startsWith("resolve-"))).toEqual([
        "resolve-1-1",
        "resolve-2-1",
      ]);
      expect(run.published).toHaveLength(3);
      expect(run.unusedAnswers).toEqual([]);
      expect(run.held).toEqual(["hold", "release", "hold", "release"]);
    });

    it("sends a resolver that stopped for a decision to the gate without committing anything", async () => {
      const run = await runWorkflow({
        mergeable: ["conflicting"],
        tasks: { "resolve-1-1": { tail: "Which side keeps the deleted file?\nSTOPPED" } },
        answers: [answer("abandon")],
      });
      const gate = run.reports.find((r) => r.status === "awaiting_decision")!;
      expect(gate.message).toContain("The resolver stopped without resolving the conflicts");
      expect(gate.message).toContain("Which side keeps the deleted file?");
      expect(run.committed.filter((message) => message.includes("Merge staging"))).toEqual([]);
      expect(names(run).some((name) => name.startsWith("check-resolve"))).toBe(false);
      expect(run.held).toEqual(["hold", "release"]);
    });

    it("keeps asking while GitHub has not computed the mergeable state, then resolves at once", async () => {
      const run = await runWorkflow({ mergeable: ["unknown", "unknown", "conflicting"] });
      expect(run.tasks.some((task) => task.name === "resolve-1-1")).toBe(true);
      expect(run.reports.map((report) => report.message)).not.toContain(
        "PR #7 now conflicts with staging. Answer resolve to resolve it.",
      );
    });

    it("resolves at once a conflict the first watch finds when GitHub never answered after the publish", async () => {
      const run = await runWorkflow({
        mergeable: Array(10).fill("unknown"),
        tasks: { "edits-1": { conflict: true } },
      });
      expect(run.tasks.some((task) => task.name === "resolve-1-1")).toBe(true);
      expect(run.unusedAnswers).toEqual([]);
      expect(run.published).toHaveLength(2);
    });

    it("asks for resolve when the watch saw the PR mergeable before the conflict", async () => {
      const run = await runWorkflow({
        mergeable: Array(10).fill("unknown"),
        tasks: { "edits-1": { conflict: true, cleared: true } },
      });
      expect(run.tasks.some((task) => task.name.startsWith("resolve-"))).toBe(false);
      expect(run.reports.map((report) => report.message)).toContain(
        "PR #7 now conflicts with staging. Answer resolve to resolve it.",
      );
    });

    it("starts the watch after a resolution from the person's turn count before it", async () => {
      const run = await runWorkflow({ mergeable: ["conflicting"] });
      const watches = run.tasks.filter((task) => task.name.startsWith("edits-"));
      // A turn the person typed while the builder was held, and the resumed builder finished
      // before the watch began, still counts.
      expect(watches[0].command).toContain("--turns 0");
      const later = await runWorkflow({
        tasks: { "edits-1": { conflict: true } },
        answers: [answer("resolve")],
      });
      const [, second, third] = later.tasks.filter((task) => task.name.startsWith("edits-"));
      expect(second.command).toContain("--turns 0");
      expect(third.command).toContain("--turns 0");
    });

    it("counts the person's turns before reporting the PR open, so a turn typed before the watch starts is handled", async () => {
      const run = await runWorkflow({});
      const [first] = run.tasks.filter((task) => task.name.startsWith("edits-"));
      expect(first.command).toContain("--turns 0");
    });
  });

  describe("finish from a gate", () => {
    const afterPr = {
      tasks: {
        "edits-1": { changes: true },
        "check-2": { exit: 1, tail: "lint failed" },
        "check-3": { exit: 1, tail: "lint failed again" },
      },
    };

    it("is offered at a decision gate once the PR is open, and not before", async () => {
      const after = await runWorkflow({ ...afterPr, answers: [answer("finish")] });
      expect(after.refused).toEqual([]);
      expect(after.unusedAnswers).toEqual([]);
      const before = await runWorkflow({
        tasks: { "check-1": { exit: 1 }, "check-2": { exit: 1 } },
        answers: [answer("finish")],
      });
      expect(before.refused[0].refusal).toContain("finish is not an answer here");
    });
  });
});
