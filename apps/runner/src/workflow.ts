import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from "cloudflare:workers";
import {
  eventTypes,
  noRecovery,
  prompts,
  type Agent,
  type Decision,
  branchFor,
  lastLines,
  runSpanId,
  stepSpanId,
  type Job,
  type PreviewDecision,
  type PromptSpec,
  type CommitGate,
  type Recovery,
  type RunStatus,
} from "@orchestrator/run-protocol";
import type { Env } from "./env.ts";
import {
  builderPrompt,
  checkRepairPrompt,
  guidancePrompt,
  openPagesPrompt,
  parseVerdict,
  resolutionReviewerPrompt,
  resolverPrompt,
  resolverRepairPrompt,
  reviewerPrompt,
  reviewRepairPrompt,
  type Finding,
} from "./prompts.ts";
import type { Watched } from "@orchestrator/sandbox/results";
import type { TaskResult } from "./run.ts";
import { agentRetryEnv } from "./task-env.ts";

// Each attempt runs once. The run tab can retry a failed operation with a new durable step name.
const once = { retries: { limit: 0, delay: 0 }, timeout: "3 minutes" } as const;
const forever = "365 days";
// The waits before the runner's own retries of a failed operation: from 10 s, doubling, at most
// 5 minutes apart, for up to 30 minutes in all.
export const autoRetryDelays = (() => {
  const delays: number[] = [];
  for (let total = 0, delay = 10; total + delay <= 1800; delay = Math.min(delay * 2, 300)) {
    delays.push(delay);
    total += delay;
  }
  return delays;
})();

const short = (commit: string) => commit.slice(0, 7);

// The watch task's outcome, the JSON line or-sandbox watch ends its output with. A watch that
// failed counts as edited: the commit that follows finds whether anything changed.
const watchOutcome = (result: TaskResult): Watched["outcome"] => {
  try {
    return (JSON.parse(result.tail.trim().split("\n").at(-1) ?? "") as Watched).outcome;
  } catch {
    return "edited";
  }
};

// The branch's commit before the person's turn that ended the watch as edited.
const watchBefore = (result: TaskResult): string | undefined => {
  try {
    return (JSON.parse(result.tail.trim().split("\n").at(-1) ?? "") as Watched).before;
  } catch {
    return undefined;
  }
};

// Whether the watch that ended as a conflict had seen the PR mergeable before.
const watchCleared = (result: TaskResult): boolean => {
  try {
    return (JSON.parse(result.tail.trim().split("\n").at(-1) ?? "") as Watched).cleared === true;
  } catch {
    return false;
  }
};

// RPC results carry a disposer that step results cannot hold; steps keep a plain JSON copy.
const plain = async <T>(value: Promise<T>) =>
  JSON.parse(JSON.stringify(await value)) as Omit<T, typeof Symbol.dispose>;

// An error that carries the failing command's output, for the span's tail.
const failure = (message: string, tail: string) => Object.assign(new Error(message), { tail });
const tailOf = (error: unknown) =>
  lastLines((error as { tail?: string }).tail ?? (error as Error).message);

type SpanAttributes = Record<string, string | number>;
type SpanRef = {
  id: string;
  // Marks the span as failed although its work returned, such as a check that exited 1.
  fail(message: string, tail?: string): void;
  // Attributes the span ends with, known only when its work returned.
  set(attributes: SpanAttributes): void;
};

// A finished task's cost, and an agent turn's model and tokens, as span attributes. What the
// sandbox could not read is left out.
export const taskAttributes = (result: TaskResult, agent?: Agent): SpanAttributes => {
  const attributes: SpanAttributes = {};
  const put = (key: string, value: string | number | undefined) => {
    if (value !== undefined) attributes[key] = value;
  };
  put("or.cpu.seconds", result.cpu_seconds);
  put("or.memory.peak_bytes", result.memory_peak_bytes);
  if (agent) attributes["gen_ai.system"] = agent === "claude" ? "anthropic" : "openai";
  put("gen_ai.request.model", result.model);
  put("gen_ai.usage.input_tokens", result.input_tokens);
  put("gen_ai.usage.output_tokens", result.output_tokens);
  put("or.usage.cache_read_tokens", result.cache_read_tokens);
  put("or.usage.cache_write_tokens", result.cache_write_tokens);
  return attributes;
};

export class RunWorkflow extends WorkflowEntrypoint<Env, Job> {
  async run(event: WorkflowEvent<Job>, step: WorkflowStep) {
    const job = event.payload;
    const id = job.runId;
    const run = () => this.env.RUN.getByName(id);
    const runSpan = runSpanId(id);
    // Spans are written only inside steps, under IDs derived from the step's name, so a replay
    // or a retried step writes each span once.
    const spanStart = (
      key: string,
      name: string,
      parent: string,
      attributes: SpanAttributes,
      opening: { error?: string; tail?: string } = {},
    ) =>
      step.do(`span start ${key}`, once, async () => {
        await run().spanStart(stepSpanId(id, key), { name, parent, attributes, ...opening });
      });
    const spanEnd = (
      key: string,
      end: { error?: string; tail?: string; attributes?: SpanAttributes } = {},
    ) =>
      step.do(`span end ${key}`, once, async () => {
        await run().spanEnd(stepSpanId(id, key), end);
      });
    // Runs `work` as a span, which ends as an error when the work throws or calls fail().
    const traced = async <T>(
      key: string,
      name: string,
      parent: string,
      attributes: SpanAttributes,
      work: (span: SpanRef) => Promise<T>,
    ): Promise<T> => {
      await spanStart(key, name, parent, attributes);
      let failed: { error: string; tail?: string } | undefined;
      let extra: SpanAttributes = {};
      try {
        const result = await work({
          id: stepSpanId(id, key),
          fail: (error, tail) => (failed = { error, tail }),
          set: (attributes) => (extra = { ...extra, ...attributes }),
        });
        await spanEnd(key, { ...failed, attributes: extra });
        return result;
      } catch (error) {
        await spanEnd(key, {
          error: (error as Error).message,
          tail: tailOf(error),
          attributes: extra,
        });
        throw error;
      }
    };
    // An operation of the run, under the run span. `kind` is or.operation, `name` the span's.
    const operation = <T>(
      key: string,
      kind: string,
      name: string,
      work: (span: SpanRef) => Promise<T>,
    ) => traced(`op ${key}`, name, runSpan, { "or.operation": kind }, work);
    // A pause for a person, from the prompt to the answer.
    const pause = async (
      key: string,
      kind: string,
      wait: () => Promise<{ answer: string; guidance?: string; error?: string; tail?: string }>,
      // The error the pause is for, shown on its span while it waits.
      opening: { error?: string; tail?: string } = {},
    ) => {
      await spanStart(key, kind, runSpan, { "or.pause": kind }, opening);
      const { answer, guidance, error, tail } = await wait();
      await spanEnd(key, {
        error,
        tail,
        attributes: {
          "or.answer": answer,
          ...(guidance?.trim() ? { "or.guidance": guidance } : {}),
        },
      });
    };
    let reports = 0;
    // A pause reports the prompt it waits on, which the run tab shows and answers are checked
    // against.
    const report = (status: RunStatus, message: string, prompt?: PromptSpec) =>
      step.do(`report ${(reports += 1)}`, once, async () => {
        await run().report(status, message, prompt);
      });
    // Runs an operation; a failure opens the recovery gate. Unless the failure cannot recover,
    // the runner also retries on its own, after the delays of autoRetryDelays, about 30 minutes
    // in all, so a network drop passes without the person. An answer at the gate ends the
    // automatic retries; after the last one the gate waits for the person, as before.
    const recover = async <T>(
      name: string,
      status: RunStatus,
      operation: (name: string, guidance?: string) => Promise<T>,
    ): Promise<T> => {
      let guidance: string | undefined;
      let failed: unknown;
      for (let attempt = 0; ; attempt += 1) {
        if (failed === undefined) {
          try {
            return await operation(attempt === 0 ? name : `${name}-retry-${attempt}`, guidance);
          } catch (error) {
            if ((error as Error).message.startsWith(noRecovery)) throw error;
            failed = error;
          }
        }
        const error = failed;
        failed = undefined;
        const message = `${name} paused: ${(error as Error).message}`;
        const key = `recovery ${name} ${attempt}`;
        let answered: Recovery | undefined;
        let recovered: { value: T } | undefined;
        await pause(
          key,
          "recovery",
          async () => {
            let latest = error;
            for (let auto = 0; auto <= autoRetryDelays.length; auto += 1) {
              const delay = autoRetryDelays[auto];
              const latestMessage = `${name} paused: ${(latest as Error).message}`;
              await report(
                "awaiting_recovery",
                delay === undefined
                  ? `${latestMessage} — automatic retries stopped after 30 minutes; answer retry once the cause is fixed.`
                  : `${latestMessage} — retrying in ${delay} s (attempt ${auto + 1} of up to 30 minutes).`,
                prompts.recovery(),
              );
              try {
                const next = await step.waitForEvent<Recovery>(
                  auto === 0
                    ? `recover ${name} ${attempt}`
                    : `recover ${name} ${attempt} auto ${auto}`,
                  {
                    type: eventTypes.recovery,
                    timeout: delay === undefined ? forever : `${delay} seconds`,
                  },
                );
                answered = next.payload;
                break;
              } catch (timeout) {
                if (delay === undefined) throw timeout;
              }
              // No answer in time: the prompt closes, so an answer now is refused, and the
              // operation runs again.
              await report(status, `Retrying ${name} automatically (attempt ${auto + 1}).`);
              const autoName = `${name}-auto-${attempt}-${auto + 1}`;
              try {
                const value = await traced(
                  `auto ${autoName}`,
                  "automatic retry",
                  stepSpanId(id, key),
                  { "or.retry.attempt": auto + 1, "or.retry.delay_s": delay },
                  () => operation(autoName, guidance),
                );
                recovered = { value };
                return { answer: "automatic retry", error: undefined, tail: undefined };
              } catch (retryError) {
                if ((retryError as Error).message.startsWith(noRecovery)) throw retryError;
                latest = retryError;
              }
            }
            guidance = answered!.text;
            if (guidance?.trim()) {
              await step.do(`record guidance ${name} ${attempt}`, once, async () => {
                await run().recordGuidance(guidance);
              });
            }
            return {
              answer: answered!.action,
              guidance,
              error: `${name} paused: ${(latest as Error).message}`,
              tail: tailOf(latest),
            };
          },
          { error: message, tail: tailOf(error) },
        );
        if (recovered) {
          await report(status, `${name} succeeded on an automatic retry.`);
          return recovered.value;
        }
        await report(status, `Retrying ${name}.${guidance ? ` Guidance: ${guidance}` : ""}`);
      }
    };

    // Starts a command, or hands an agent its turn in the role's tab, and waits for the event the Run object sends when it exits.
    const task = async (
      name: string,
      parent: string,
      spec: {
        log: string;
        title: string;
        cwd?: string;
        command?: string;
        agent?: Agent;
        prompt?: string;
        fresh?: boolean;
        verdict?: boolean;
      },
    ) => {
      return traced(`task ${name}`, spec.title, parent, { "or.task": name }, async (span) => {
        await step.do(`start ${name}`, once, async () => {
          await run().startTask({ name, ...spec });
        });
        const done = await step.waitForEvent<TaskResult>(`wait ${name}`, {
          type: `task-${name}`,
          timeout: "6 hours",
        });
        const result = done.payload;
        span.set(taskAttributes(result, spec.agent));
        if (result.error) throw failure(result.error, result.tail);
        if (result.exit !== 0) span.fail(`${spec.title} exited ${result.exit}`, result.tail);
        return result;
      });
    };

    await step.do("run span", once, async () => {
      await run().spanStart(runSpan, {
        name: `run #${job.runNumber}`,
        // The agent CLIs' retry settings, once per run.
        attributes: {
          "or.run.number": job.runNumber,
          ...Object.fromEntries(
            Object.entries(agentRetryEnv).map(([name, value]) => [
              `or.agent.${name.toLowerCase()}`,
              Number(value),
            ]),
          ),
          "or.agent.codex_retries": "codex defaults",
        },
      });
    });

    try {
      await recover("prepare", "preparing", (name) =>
        operation(name, "prepare", "prepare", () =>
          step.do(name, once, async () => {
            await run().prepare();
          }),
        ),
      );
      await report("building", `Sandbox ready on branch ${branchFor(job)}`);
      if (job.install) {
        await recover("install", "building", (name) =>
          operation(name, "install", "install", async (span) => {
            const install = await task(name, span.id, {
              log: "checks",
              title: "install",
              command: job.install,
            });
            if (install.exit !== 0) {
              throw failure(
                `Install failed (exit ${install.exit}). See the checks tab.`,
                install.tail,
              );
            }
          }),
        );
      }

      // The builder's next turn, or null to go on to the checks without one.
      let prompt: string | null = builderPrompt(job);
      let previewed: string | null = null;
      // Repair turns spent this round, for failed checks and blocking reviews together.
      let repairs = 0;
      let round = 0;
      let candidate = job.baseCommit;
      let decisions = 0;
      let watches = 0;
      let resolutions = 0;
      let mergeChecks = 0;
      let holds = 0;
      // GitHub had not computed the PR's mergeable state when the checks after the last publish
      // gave up, so a conflict the first watch finds is that same conflict, resolved at once.
      let mergeableUnknown = false;
      // The person's turn count the next watch starts from, after a resolution.
      let turnsSeen: number | undefined;
      // The open PR conflicts with staging as far as the run knows, so its prompt offers resolve.
      let conflicted = false;
      // What the run did, as the run tab shows it, for the PR's body. Rebuilt the same way when
      // the workflow replays, from the steps' saved results.
      const steps: string[] = [];
      let published: { url: string; commit: string } | undefined;
      // The last blocking review, which the next review checks the fixes against.
      let previous: { commit: string; findings: Finding[] } | undefined;
      // The latest review's minor findings, for the PR body.
      let minor: Finding[] = [];

      // The PR as the run tab names it, and the prompt it waits at while the PR is open.
      const prLabel = (url: string) => `PR #${/\/pull\/(\d+)/.exec(url)?.[1] ?? url}`;
      const prPrompt = () => prompts.pr({ conflicted });

      // A builder turn that moved the branch (the builder committed, merged, or pushed on its
      // own) stops the run here, before anything is committed, checked, reviewed, or published.
      // Null when the branch did not move. Otherwise the person's answer, with the sandbox
      // already reset to the last published commit (before any PR, the run's start) for retry
      // and abandon.
      let stops = 0;
      // What the branch did since `from`, in a step named `name`.
      const branchSince = (name: string, from: string, pr?: { url: string; commit: string }) =>
        step.do(name, once, () => plain(run().moved(from, pr)));
      const stopForCommits = async (
        moved: Awaited<ReturnType<typeof branchSince>>,
        from: string,
        turn: string,
        pr?: { url: string; commit: string },
      ): Promise<
        { action: "accept" } | { action: "abandon" } | { action: "retry"; text: string }
      > => {
        stops += 1;
        const number = stops;
        const count = moved.commits.length;
        const commits = `${count} commit${count === 1 ? "" : "s"}`;
        const onGithub =
          moved.onGithub === undefined
            ? ""
            : moved.onGithub === 0
              ? " None of them is on the PR on GitHub."
              : ` ${moved.onGithub} of them ${moved.onGithub === 1 ? "is" : "are"} already on the PR on GitHub.`;
        const reset = pr?.commit ?? job.baseCommit;
        const what = count
          ? `committed on its own during ${turn}: ${short(from)}..${short(moved.head)} (${commits})`
          : `moved the branch on its own during ${turn}, from ${short(from)} to ${short(moved.head)}`;
        const message = `The builder ${what}.${onGithub} Nothing was checked, reviewed, or published.`;
        await report(
          "awaiting_recovery",
          message,
          prompts.committed({
            accept: `takes the branch as the builder left it and sends it through the check and review`,
            abandon: pr
              ? `resets the sandbox to ${short(reset)}, the last published commit`
              : `resets the sandbox to ${short(reset)}, the run's starting commit, and ends the run`,
          }),
        );
        let answer!: CommitGate;
        let guidance: string | undefined;
        await pause(`committed ${number}`, "recovery", async () => {
          ({ payload: answer } = await step.waitForEvent<CommitGate>(`committed ${number}`, {
            type: eventTypes.recovery,
            timeout: forever,
          }));
          guidance = answer.action === "retry" ? answer.text : undefined;
          if (guidance?.trim()) {
            await step.do(`record guidance committed ${number}`, once, async () => {
              await run().recordGuidance(guidance);
            });
          }
          return { answer: answer.action, guidance, error: message };
        });
        steps.push(
          {
            retry: "The builder committed on its own; the person asked it to try again",
            accept: "The builder committed on its own; the person took its commits",
            abandon: "The builder committed on its own; the person abandoned the round",
          }[answer.action],
        );
        if (answer.action === "accept") return { action: "accept" };
        await recover(`restore moved ${number}`, "building", (name) =>
          step.do(name, once, async () => {
            await run().restore(reset);
          }),
        );
        if (answer.action === "abandon") {
          if (moved.onGithub) {
            await report(
              "building",
              "The PR holds commits the runner did not publish and must be fixed by hand.",
            );
          }
          return { action: "abandon" };
        }
        return {
          action: "retry",
          text: guidance?.trim() ? guidancePrompt(guidance, message) : "",
        };
      };

      // After the PR opens, the person asks the builder tab for more changes. When a builder
      // turn they typed ends with the files changed (or-agent counts it in person-turns), the
      // changes go through the same preview, check, and review, then to the same PR.
      // Returns true once the PR has merged, which ends the workflow: ctrl close on the Mac then
      // finishes the run, and the sandbox stays with the Run object until then.
      // After a resolution the watch counts from the person's turns before it, so a request
      // they typed while the builder was held, and the builder ran once it was back, is handled.
      const waitForEdits = async (start: { url: string; commit: string }) => {
        let pr = start;
        // Reports the PR as open. The person's turns are counted first, so a turn they type
        // between this report and the start of the next watch is still handled by that watch.
        const reportOpen = async (message: string) => {
          const counted = await step.do(`turns before watch ${watches + 1}`, once, () =>
            run().personTurns(),
          );
          turnsSeen ??= counted;
          await report("pr_open", message, prPrompt());
        };
        let pending = mergeableUnknown;
        mergeableUnknown = false;
        await reportOpen(
          `PR ${pr.url} at ${short(pr.commit)}. For more changes, ask the builder tab: when it finishes a turn that changed files, they go through ${job.ui ? "the preview, " : ""}the check and review to this PR.`,
        );
        for (;;) {
          let outcome: Watched["outcome"] = "edited";
          let turnBefore: string | undefined = pr.commit;
          let cleared = false;
          {
            watches += 1;
            const turns = turnsSeen === undefined ? "" : ` --turns ${turnsSeen}`;
            turnsSeen = undefined;
            const name = `edits-${watches}`;
            const watched = await operation(name, "watch", `watch ${watches}`, (span) =>
              traced(
                `task ${name}`,
                "waiting for the builder's changes",
                span.id,
                { "or.task": name },
                async () => {
                  await step.do(`start ${name}`, once, async () => {
                    await run().startTask({
                      name,
                      log: "watch",
                      title: "waiting for the builder's changes",
                      command: `or-sandbox watch --commit ${pr.commit}${conflicted ? " --conflicting" : ""}${turns}`,
                    });
                  });
                  return step.waitForEvent<TaskResult>(`wait ${name}`, {
                    type: `task-${name}`,
                    timeout: forever,
                  });
                },
              ),
            );
            outcome = watchOutcome(watched.payload);
            turnBefore = watchBefore(watched.payload);
            cleared = watchCleared(watched.payload);
          }
          const resolveAtOnce = pending && outcome === "conflict" && !cleared;
          pending = false;
          if (resolveAtOnce) {
            conflicted = true;
            await report(
              "building",
              `${prLabel(pr.url)} conflicts with ${job.baseBranch}. Resolving it in the resolver tab.`,
            );
            await resolveConflicts(pr);
            pr = published!;
            await reportOpen(
              `PR ${pr.url} at ${short(pr.commit)}.${conflicted ? ` It still conflicts with ${job.baseBranch}: answer resolve to try again.` : ""}`,
            );
            continue;
          }
          if (outcome === "conflict") {
            // Nothing happens until the person answers resolve.
            conflicted = true;
            await reportOpen(
              `${prLabel(pr.url)} now conflicts with ${job.baseBranch}. Answer resolve to resolve it.`,
            );
            continue;
          }
          if (outcome === "resolve") {
            await report(
              "building",
              `Resolving the conflicts of ${prLabel(pr.url)} with ${job.baseBranch} in the resolver tab.`,
            );
            await resolveConflicts(pr);
            pr = published!;
            await reportOpen(
              `PR ${pr.url} at ${short(pr.commit)}.${conflicted ? ` It still conflicts with ${job.baseBranch}: answer resolve to try again.` : ""}`,
            );
            continue;
          }
          if (outcome === "merged") {
            // ctrl close on the Mac finishes the run from here: it checks the merge and the
            // sandbox, closes the issue in Beads, and removes the run.
            await report(
              "pr_merged",
              `PR ${pr.url} has merged. Close ${job.issue} from the Mac with ctrl close: it checks the sandbox, closes the issue, and cleans up.`,
              prompts.pr(),
            );
            return true;
          }
          await report("building", "The builder changed files after the PR opened.");
          steps.push(`Builder changes after the PR opened (${job.builder})`);
          const before = turnBefore ?? pr.commit;
          const moved = await recover(`moved edits ${watches}`, "building", (stepName) =>
            branchSince(stepName, before, pr),
          );
          const stop = moved.moved
            ? await stopForCommits(moved, before, "a builder turn after the PR opened", pr)
            : undefined;
          if (stop?.action === "retry") {
            candidate = pr.commit;
            prompt =
              stop.text || "Continue with the changes you were making, within the issue's scope.";
            repairs = 0;
            previous = undefined;
            return false;
          }
          if (stop?.action === "abandon") {
            await reportOpen(`PR ${pr.url} is current: the round was abandoned.`);
            continue;
          }
          const changed = await recover(`edits commit ${watches}`, "building", (stepName) =>
            step.do(stepName, once, () =>
              plain(run().commit("Changes after the PR opened", job.builder)),
            ),
          );
          if (changed.commit !== pr.commit) {
            candidate = changed.commit;
            prompt = null;
            repairs = 0;
            previous = undefined;
            return false;
          }
          await reportOpen(`PR ${pr.url} is current: the builder's turn left no changes.`);
        }
      };

      // Abandoning a round after the PR opened puts the checkout back at the published commit,
      // then waits at the PR again: "edited" when the builder changed files there, "merged" once
      // the PR merged. Before the PR, abandoning ends the run.
      // `restored` says the sandbox was already reset to the published commit.
      const abandonRound = async (restored = false): Promise<"ended" | "edited" | "merged"> => {
        if (!published) return "ended";
        const pr = published;
        if (!restored) {
          await recover(`restore ${round}`, "building", (name) =>
            step.do(name, once, async () => {
              await run().restore(pr.commit);
            }),
          );
        }
        candidate = pr.commit;
        previewed = pr.commit;
        return (await waitForEdits(pr)) ? "merged" : "edited";
      };

      // Pauses for a person. `context` reaches the builder with the person's guidance; it
      // defaults to the question. `accept` offers moving on as it is, saying what that does. The
      // runner refuses an answer the prompt does not offer, so only offered answers arrive.
      const decide = async (
        question: string,
        {
          context = question,
          accept,
          actor = "builder",
        }: { context?: string; accept?: string; actor?: "builder" | "resolver" } = {},
      ): Promise<{ action: "retry"; prompt: string } | { action: "accept" | "abandon" }> => {
        const abandon = published
          ? "discards this round and resets the sandbox to the last published PR revision"
          : "ends the run without a PR";
        await report(
          "awaiting_decision",
          question.replace(/[.!?]?$/, "."),
          prompts.decision({ accept, abandon }),
        );
        decisions += 1;
        const number = decisions;
        let payload!: Decision;
        await pause(`decision ${number}`, "decision", async () => {
          ({ payload } = await step.waitForEvent<Decision>(`decision ${number}`, {
            type: eventTypes.decision,
            timeout: forever,
          }));
          if (payload.action === "retry" && payload.text.trim()) {
            await step.do(`record guidance ${number}`, once, async () => {
              await run().recordGuidance((payload as { text: string }).text);
            });
          }
          return {
            answer: payload.action,
            ...(payload.action === "retry" ? { guidance: payload.text } : {}),
          };
        });
        steps.push(
          {
            retry: `The person asked the ${actor} to try again`,
            accept: "The person went on as it was",
            abandon: "The person abandoned the round",
          }[payload.action],
        );
        return payload.action === "retry"
          ? { action: "retry", prompt: guidancePrompt(payload.text, context) }
          : { action: payload.action };
      };

      // The project's check on a commit: the sandbox checks out nothing else while it runs, and
      // files it wrote go to a stash so the commit stays as checked.
      const checkCommit = (key: string, label: string, commit: string) =>
        recover(key, "verifying", (name) =>
          operation(name, "check", `check ${label}`, async (span) => {
            await step.do(`candidate before ${name}`, once, async () => {
              await run().verifyCandidate(commit);
            });
            const result = await task(name, span.id, {
              log: "checks",
              title: `check ${short(commit)}`,
              command: job.check,
            });
            const stashed = await step.do(`candidate after ${name}`, once, () =>
              plain(run().settleAfterCheck(commit, name)),
            );
            if (stashed.length) {
              await report(
                "verifying",
                `The check wrote ${stashed.length} file(s), saved in git stash so ${short(commit)} stays as checked: ${stashed.slice(0, 5).join(", ")}${stashed.length > 5 ? ", …" : ""}`,
              );
            }
            if (result.exit !== 0) span.fail(`${job.check} exited ${result.exit}`, result.tail);
            return result;
          }),
        );

      // A review of a commit in the reviewer's own checkout, by the reviewer's agent in a new
      // session. `promptFor` writes the review's prompt, in a step named after `name`.
      const reviewCommit = (
        key: string,
        label: string,
        commit: string,
        promptFor: (name: string) => Promise<string>,
      ) =>
        recover(key, "in_code_review", (name, guidance) =>
          operation(name, "review", `review ${label}`, async (span) => {
            const dir = await step.do(`checkout ${name}`, once, () =>
              run().reviewCheckout(name, commit),
            );
            const prompt = await promptFor(name);
            const reviewed = await task(name, span.id, {
              log: "reviewer",
              title: `review of ${short(commit)}`,
              cwd: dir,
              agent: job.reviewer,
              prompt: guidance ? `${prompt}\n\nRetry guidance: ${guidance}` : prompt,
              fresh: true,
              verdict: true,
            });
            if (reviewed.exit !== 0) {
              throw failure(
                `The review failed (exit ${reviewed.exit}): ${reviewed.tail}`,
                reviewed.tail,
              );
            }
            if (!reviewed.verdict) {
              throw new Error(
                "The reviewer finished without writing its verdict file. See the reviewer tab.",
              );
            }
            return parseVerdict(reviewed.verdict);
          }),
        );

      // Resolves the PR's conflicts with the base branch (staging) on a path of its own, which the
      // builder takes no part in: the runner brings staging in, the resolver agent edits the
      // conflicted files, the runner commits, checks, and has the result reviewed as a conflict
      // resolution only, then pushes it to the same PR. A resolution the person abandons leaves
      // the sandbox at the last published commit. Returns whether it pushed.
      const resolveHeld = async (pr: { url: string; commit: string }): Promise<boolean> => {
        resolutions += 1;
        const n = resolutions;
        const base = job.baseBranch;
        const brought = await recover(`merge-${n}`, "building", (name) =>
          operation(name, "merge", `merge ${base} ${n}`, () =>
            step.do(name, once, () => plain(run().bringInBase())),
          ),
        );
        if (brought.state === "up-to-date") {
          conflicted = false;
          await report("building", `${prLabel(pr.url)} already holds ${base}: nothing to resolve.`);
          return false;
        }
        const sides = { ours: pr.commit, theirs: brought.base, base };
        const mergeMessage = `Merge ${base} into ${branchFor(job)} (${job.issue})`;
        // `agent` is the resolver for its own changes, none for a merge that applied cleanly.
        const commitAs = (name: string, message: string, agent?: Agent) =>
          operation(name, "commit", `commit ${name}`, () =>
            step.do(name, once, () => plain(run().commit(message, agent))),
          );
        let commit: string | undefined;
        let next: string | null = null;
        if (brought.state === "clean") {
          await report("building", `${base} merges into the branch cleanly. Committing the merge.`);
          commit = (
            await recover(`commit-merge-${n}`, "building", (name) => commitAs(name, mergeMessage))
          ).commit;
          steps.push(`${base} merged into the branch without conflicts`);
        } else {
          next = resolverPrompt(job, base, brought.files);
          steps.push(`${base} conflicted with the branch in ${brought.files.length} file(s)`);
        }
        // The resolver's turns, and the repairs its failures may send back to it: markers have their own count, failed checks and blocking reviews share one.
        let turn = 0;
        let markerRepairs = 0;
        let repairs = 0;
        let earlier: { commit: string; findings: Finding[] } | undefined;
        // The decision gate: the next prompt for the resolver, or null when the person abandons.
        const gate = async (question: string, context: string) => {
          const answer = await decide(question, { context, actor: "resolver" });
          return answer.action === "retry" ? resolverRepairPrompt(answer.prompt) : null;
        };
        const resolution = async (): Promise<"pushed" | "abandoned"> => {
          for (;;) {
            if (next !== null) {
              turn += 1;
              const turnPrompt = next;
              next = null;
              await report(
                "building",
                `Resolver turn ${turn} (${job.resolver}), in the resolver tab`,
              );
              const turnResult = await recover(
                `resolve-${n}-${turn}`,
                "building",
                (name, guidance) =>
                  operation(name, "resolve", `resolve ${n}.${turn}`, async (span) => {
                    const result = await task(name, span.id, {
                      log: "resolver",
                      title: `resolver turn ${n}.${turn}`,
                      agent: job.resolver,
                      prompt: guidance
                        ? resolverRepairPrompt(guidancePrompt(guidance, turnPrompt))
                        : turnPrompt,
                      // Each resolution starts a new session, which its repairs continue.
                      fresh: turn === 1,
                    });
                    if (result.exit !== 0) {
                      throw failure(
                        `Resolver turn ${turn} failed (exit ${result.exit}): ${result.tail}`,
                        result.tail,
                      );
                    }
                    return result;
                  }),
              );
              steps.push(`Resolver turn ${turn} (${job.resolver})`);
              // A resolver that stopped for a decision ends its message with STOPPED, or without
              // the RESOLVED line: nothing is committed, and the person decides.
              const lastLine = turnResult.tail.trim().split("\n").at(-1)?.trim();
              if (lastLine !== "RESOLVED") {
                next = await gate(
                  `The resolver stopped without resolving the conflicts: ${turnResult.tail.trim().slice(-300)}`,
                  `The resolver stopped and said:\n\n${turnResult.tail.trim()}`,
                );
                if (next === null) return "abandoned";
                continue;
              }
              const left = await recover(`markers-${n}-${turn}`, "building", (name) =>
                step.do(name, once, () => plain(run().markers(brought.files))),
              );
              if (left.length) {
                const names = left.join(", ");
                const repair = `Conflict markers are still in ${names}. Resolve every conflict there, keeping the intent of both sides, and remove the markers.`;
                if (markerRepairs < job.repairs) {
                  markerRepairs += 1;
                  await report(
                    "building",
                    `Conflict markers are left in ${names}, repair ${markerRepairs} of ${job.repairs}`,
                  );
                  next = resolverRepairPrompt(repair);
                  continue;
                }
                next = await gate(
                  `Conflict markers are left in ${names} with no repairs left`,
                  repair,
                );
                if (next === null) return "abandoned";
                continue;
              }
              const committed = await recover(`commit-${n}-${turn}`, "building", (name) =>
                commitAs(
                  name,
                  commit ? `${mergeMessage}, resolver repair ${turn}` : mergeMessage,
                  job.resolver,
                ),
              );
              if (commit && !committed.changed) {
                next = await gate(
                  `The resolver made no new changes to ${short(commit)}`,
                  `The resolver changed nothing after ${short(commit)}, which still has the problem above.`,
                );
                if (next === null) return "abandoned";
                continue;
              }
              commit = committed.commit;
            }
            const resolved = commit!;
            await report("verifying", `Checking ${short(resolved)} with ${job.check}`);
            const checked = await checkCommit(
              `check-resolve-${n}-${turn}`,
              `resolution ${n}`,
              resolved,
            );
            steps.push(
              checked.exit === 0
                ? "Check passed on the resolution"
                : "Check failed on the resolution",
            );
            if (checked.exit !== 0) {
              if (repairs < job.repairs) {
                repairs += 1;
                await report(
                  "building",
                  `Check failed on ${short(resolved)}, repair ${repairs} of ${job.repairs}`,
                );
                next = resolverRepairPrompt(checkRepairPrompt(job, checked.tail));
                continue;
              }
              next = await gate(
                `Check failed on ${short(resolved)} with no repairs left`,
                `The project's check (\`${job.check}\`) failed on ${short(resolved)}:\n\n${checked.tail}`,
              );
              if (next === null) return "abandoned";
              continue;
            }
            await report(
              "in_code_review",
              `Reviewing the resolution ${short(resolved)} (${job.reviewer}), in the reviewer tab`,
            );
            const verdict = await reviewCommit(
              `review-resolve-${n}-${turn}`,
              `resolution ${n}`,
              resolved,
              async () => resolutionReviewerPrompt(job, { ...sides, commit: resolved }, earlier),
            );
            const blocking = verdict.findings.filter((finding) => finding.severity === "blocking");
            steps.push(
              `Review of the resolution (${job.reviewer}): ${verdict.pass ? "passed" : `${blocking.length} blocking issue(s)`}`,
            );
            if (verdict.pass) return "pushed";
            earlier = { commit: resolved, findings: verdict.findings };
            if (repairs < job.repairs) {
              repairs += 1;
              await report(
                "building",
                `Review found ${blocking.length} blocking issue(s) in the resolution ${short(resolved)}, repair ${repairs} of ${job.repairs}`,
              );
              next = resolverRepairPrompt(reviewRepairPrompt(verdict.findings));
              continue;
            }
            next = await gate(
              `Review still blocks the resolution ${short(resolved)}: ${blocking.map((f) => f.summary).join(" · ")}`,
              reviewRepairPrompt(verdict.findings),
            );
            if (next === null) return "abandoned";
          }
        };
        if ((await resolution()) === "abandoned") {
          await recover(`restore resolution ${n}`, "building", (name) =>
            step.do(name, once, async () => {
              await run().restore(pr.commit);
            }),
          );
          candidate = pr.commit;
          previewed = pr.commit;
          await report(
            "building",
            `The resolution was abandoned: the sandbox is back at ${short(pr.commit)}, the last published commit.`,
          );
          return false;
        }
        const resolved = commit!;
        steps.push(`Conflicts with ${base} resolved by ${job.resolver}, pushed to the same PR`);
        await report("publishing", `Pushing ${short(resolved)} to ${prLabel(pr.url)}`);
        published = await recover(`publish resolution ${n}`, "publishing", (name) =>
          operation(name, "publish", `publish resolution ${n}`, () =>
            step.do(name, { ...once, timeout: "5 minutes" }, () =>
              plain(run().publish(resolved, steps, pr.url, minor)),
            ),
          ),
        );
        conflicted = false;
        candidate = resolved;
        previewed = resolved;
        return true;
      };

      // The builder's CLI is stopped while the resolution runs, so nothing the person asks of it
      // edits the checkout; its tab starts it again after. A resolution that pushed is checked
      // against GitHub once more, as after any publish: staging may have moved meanwhile.
      const resolveConflicts = async (pr: { url: string; commit: string }): Promise<void> => {
        holds += 1;
        const hold = holds;
        // The earliest count is kept across resolutions that follow each other.
        const turns = await step.do(`turns before hold ${hold}`, once, () => run().personTurns());
        turnsSeen ??= turns;
        await step.do(`hold builder ${hold}`, once, async () => {
          await run().holdBuilder();
        });
        let pushed: boolean;
        try {
          pushed = await resolveHeld(pr);
        } finally {
          await step.do(`release builder ${hold}`, once, async () => {
            await run().releaseBuilder();
          });
        }
        if (pushed) await resolveAfterPublish(published!);
      };

      // After every publish: asks GitHub whether the PR conflicts with staging, and when it does,
      // resolves it at once without an answer.
      const resolveAfterPublish = async (pr: { url: string; commit: string }): Promise<void> => {
        // GitHub may take longer than one ask to compute it: ask again, for about a quarter of
        // an hour at most, before leaving it to the PR watch.
        let state = "unknown";
        for (let asks = 0; asks < 10 && state === "unknown"; asks += 1) {
          mergeChecks += 1;
          state = await recover(`mergeable ${mergeChecks}`, "publishing", (name) =>
            operation(name, "mergeable", `ask GitHub if ${prLabel(pr.url)} conflicts`, () =>
              step.do(name, { ...once, timeout: "5 minutes" }, () => run().mergeable(pr.url)),
            ),
          );
        }
        mergeableUnknown = state === "unknown";
        conflicted = state === "conflicting";
        if (!conflicted) return;
        await report(
          "building",
          `${prLabel(pr.url)} conflicts with ${job.baseBranch}. Resolving it in the resolver tab.`,
        );
        await resolveConflicts(pr);
      };

      for (;;) {
        round += 1;
        if (prompt !== null) {
          await report("building", `Builder turn ${round} (${job.builder}), in the builder tab`);
          const turnPrompt: string = prompt;
          const before = await step.do(`head before build-${round}`, once, () => run().head());
          // The branch is checked as soon as the turn ends, also when the turn failed: a builder
          // that committed and then failed must not get another turn before it is reported.
          const built = await recover(`build-${round}`, "building", (name, guidance) =>
            operation(name, "build", `build ${round}`, async (span) => {
              let result: TaskResult | undefined;
              let failed: unknown;
              try {
                result = await task(name, span.id, {
                  log: "builder",
                  title: `builder turn ${round}`,
                  agent: job.builder,
                  prompt: guidance ? guidancePrompt(guidance, turnPrompt) : turnPrompt,
                });
              } catch (error) {
                failed = error;
              }
              const moved = await branchSince(`moved ${name}`, before, published);
              if (moved.moved) return { moved, result };
              if (failed) throw failed;
              if (result!.exit !== 0) {
                throw failure(
                  `Builder turn ${round} failed (exit ${result!.exit}): ${result!.tail}`,
                  result!.tail,
                );
              }
              return { result: result! };
            }),
          );
          const stop = built.moved
            ? await stopForCommits(built.moved, before, `builder turn ${round}`, published)
            : undefined;
          if (stop?.action === "retry") {
            prompt = stop.text || turnPrompt;
            continue;
          }
          if (stop?.action === "abandon") {
            const after = await abandonRound(true);
            if (after === "merged") return;
            if (after === "edited") continue;
            break;
          }
          const committed = await recover(`commit ${round}`, "building", (name) =>
            operation(name, "commit", `commit ${round}`, () =>
              step.do(name, once, () => plain(run().commit(`Builder turn ${round}`, job.builder))),
            ),
          );
          steps.push(`Builder turn ${round} (${job.builder})`);
          if (!committed.ahead || (!stop && round > 1 && !committed.changed)) {
            const next = await decide(
              `The builder made no ${round > 1 ? "new " : ""}changes: ${(built.result?.tail ?? "").slice(0, 300)}`,
              committed.ahead ? { accept: `goes on with ${short(committed.commit)}` } : {},
            );
            if (next.action === "abandon") {
              const after = await abandonRound();
              if (after === "merged") return;
              if (after === "edited") continue;
              break;
            }
            if (next.action === "retry") {
              prompt = next.prompt;
              continue;
            }
          }
          candidate = committed.commit;
        }
        prompt = null;

        if (job.ui && previewed !== candidate) {
          await recover(`preview ${round}`, "building", (name) =>
            operation(name, "preview", `preview ${round}`, () =>
              step.do(name, { ...once, timeout: "5 minutes" }, async () => {
                await run().openPreview();
              }),
            ),
          );
          // The page to try must be open in the front tab. A wrong front tab gets the builder one
          // more turn; if that fails too, the gate opens with the address in the run tab.
          let openLine = "";
          if (!job.preview) {
            let front = await step.do(`browser tabs ${round}`, once, () =>
              plain(run().browserTabs()),
            );
            if (front.problem) {
              await report(
                "building",
                `The browser is not ready: ${front.problem} Asking the builder to open the pages.`,
              );
              const opened = await recover(`open pages ${round}`, "building", (name, guidance) =>
                operation(name, "build", `open pages ${round}`, (span) => {
                  const text = openPagesPrompt(front.problem!);
                  return task(name, span.id, {
                    log: "builder",
                    title: `builder turn ${round}, open pages`,
                    agent: job.builder,
                    prompt: guidance ? guidancePrompt(guidance, text) : text,
                  });
                }),
              );
              front = await step.do(`browser tabs again ${round}`, once, () =>
                plain(run().browserTabs()),
              );
              if (front.problem) {
                // The page to open: the first address the builder's summary named, else the dev
                // server's root.
                const named = /https?:\/\/[^\s"'<>)\]]+/
                  .exec(opened.tail ?? "")?.[0]
                  ?.replace(/[.,;:!?'"]+$/, "");
                const page = named ?? front.address;
                openLine = ` The browser is still not ready (${front.problem}) Open ${page || "the app's page"} in the viewer.`;
              }
            }
          }
          await report(
            "awaiting_ui_review",
            job.preview
              ? `Preview of ${short(candidate)} is running in the run's sandbox. Open it on your iPhone with the link the run tab prints and ask the builder tab for any changes. Approve once it is right and the builder is done.`
              : `Preview of ${short(candidate)} is open in the run's browser. Try it through the viewer and ask the builder tab for any changes. Approve once it is right and the builder is done.${openLine}`,
            prompts.preview(),
          );
          await pause(`preview ${round}`, "preview", async () => {
            await step.waitForEvent<PreviewDecision>(`preview decision ${round}`, {
              type: eventTypes.preview,
              timeout: forever,
            });
            return { answer: "approve" };
          });
          // Turns the person typed in the builder tab during the preview start from the commit
          // the preview opened on. One that moved the branch stops here, before its work is
          // committed.
          const previewMoved = await recover(`moved preview ${round}`, "building", (name) =>
            branchSince(name, candidate, published),
          );
          if (previewMoved.moved) {
            const stop = await stopForCommits(
              previewMoved,
              candidate,
              "a builder turn during the preview",
              published,
            );
            if (stop.action === "retry") {
              prompt = stop.text || builderPrompt(job);
              continue;
            }
            if (stop.action === "abandon") {
              const after = await abandonRound(true);
              if (after === "merged") return;
              if (after === "edited") continue;
              break;
            }
          }
          // Changes made in the builder tab since the turn go in with the approval.
          const approved = await recover(`approve ${round}`, "building", (name) =>
            step.do(name, once, () => plain(run().commit("Changes from the preview", job.builder))),
          );
          steps.push(
            approved.commit === candidate
              ? "Preview approved"
              : "Preview approved, with changes from the builder tab",
          );
          candidate = approved.commit;
          previewed = candidate;
        }

        await report("verifying", `Checking ${short(candidate)} with ${job.check}`);
        const checked = await checkCommit(`check-${round}`, `${round}`, candidate);
        steps.push(checked.exit === 0 ? "Check passed" : "Check failed");
        if (checked.exit !== 0) {
          if (repairs < job.repairs) {
            repairs += 1;
            await report(
              "building",
              `Check failed on ${short(candidate)}, repair ${repairs} of ${job.repairs}`,
            );
            prompt = checkRepairPrompt(job, checked.tail);
            continue;
          }
          const next = await decide(`Check failed on ${short(candidate)} with no repairs left`, {
            context: `The project's check (\`${job.check}\`) failed on ${short(candidate)}:\n\n${checked.tail}`,
            accept: "sends it to review with the failing check",
          });
          if (next.action === "abandon") {
            const after = await abandonRound();
            if (after === "merged") return;
            if (after === "edited") continue;
            break;
          }
          if (next.action === "retry") {
            repairs = 0;
            // The person's guidance starts a new round, so its first review is a full one.
            previous = undefined;
            prompt = next.prompt;
            continue;
          }
        }

        await report(
          "in_code_review",
          `Reviewing ${short(candidate)} (${job.reviewer}), in the reviewer tab`,
        );
        const verdict = await reviewCommit(`review-${round}`, `${round}`, candidate, async (name) =>
          reviewerPrompt(
            job,
            candidate,
            previous,
            await step.do(`requests before ${name}`, once, () => plain(run().requests())),
          ),
        );
        const blocking = verdict.findings.filter((finding) => finding.severity === "blocking");
        // A re-review raises no new minor notes, so the earlier ones stay for the PR body.
        const seen = new Set<string>();
        minor = [
          ...(previous ? minor : []),
          ...verdict.findings.filter((finding) => finding.severity !== "blocking"),
        ].filter((finding) => {
          const key = `${finding.file}\n${finding.summary}`;
          return !seen.has(key) && !!seen.add(key);
        });
        steps.push(
          `Review ${round} (${job.reviewer}): ${verdict.pass ? "passed" : `${blocking.length} blocking issue(s)`}`,
        );
        if (!verdict.pass) {
          previous = { commit: candidate, findings: verdict.findings };
          if (repairs < job.repairs) {
            repairs += 1;
            await report(
              "building",
              `Review found ${blocking.length} blocking issue(s) on ${short(candidate)}, repair ${repairs} of ${job.repairs}`,
            );
            prompt = reviewRepairPrompt(verdict.findings);
            continue;
          }
          const next = await decide(
            `Review still blocks ${short(candidate)}: ${blocking.map((f) => f.summary).join(" · ")}`,
            {
              context: reviewRepairPrompt(verdict.findings),
              accept: published
                ? "updates the PR with these findings"
                : job.publish === false
                  ? "ends the run as reviewed with these findings"
                  : "opens the PR with these findings",
            },
          );
          if (next.action === "abandon") {
            const after = await abandonRound();
            if (after === "merged") return;
            if (after === "edited") continue;
            break;
          }
          if (next.action === "retry") {
            repairs = 0;
            // The person's guidance starts a new round, so its first review is a full one.
            previous = undefined;
            prompt = next.prompt;
            continue;
          }
        }
        // A run dispatched with --no-publish ends here: nothing is pushed and no PR opens.
        if (job.publish === false) {
          await report(
            "reviewed",
            `Reviewed ${short(candidate)}; not published (--no-publish). Close it with ctrl close.`,
          );
          return;
        }
        await report("publishing", `Publishing ${short(candidate)}`);
        published = await recover(`publish ${round}`, "publishing", (name) =>
          operation(name, "publish", `publish ${round}`, () =>
            step.do(name, { ...once, timeout: "5 minutes" }, () =>
              plain(run().publish(candidate, steps, published?.url, minor)),
            ),
          ),
        );
        // The resolution may publish a newer commit, so `published` is read after it.
        await resolveAfterPublish(published);
        if (await waitForEdits(published)) return;
      }
      await report("abandoned", "Abandoned. The sandbox stays until ctrl close.");
    } catch (error) {
      await step.do("report failure", once, async () => {
        await run().spanEnd(runSpan, { error: (error as Error).message, tail: tailOf(error) });
        await run().report("failed", (error as Error).message);
      });
    }
  }
}
