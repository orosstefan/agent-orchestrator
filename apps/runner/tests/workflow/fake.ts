// Runs RunWorkflow in-process: a fake Workflow `step` and a fake Run object with a simulated
// checkout. Tasks finish at once with the scenario's results, and the person gives the next of
// the scenario's answers whenever the run waits for one, checked against the open prompt as the
// runner checks them, so a whole run takes milliseconds.
import type { WorkflowEvent, WorkflowStep } from "cloudflare:workers";
import {
  canFinish,
  checkAnswer,
  openPrompt,
  type Job,
  type Prompt,
  type PromptSpec,
  type RunStatus,
} from "@orchestrator/run-protocol";
import type { Env } from "../../src/env.ts";
import { RunWorkflow } from "../../src/workflow.ts";

export const baseCommit = "b".repeat(40);
export const prUrl = "https://github.com/sample-owner/todo-app/pull/7";

export const job = (overrides: Partial<Job> = {}): Job => ({
  runId: "todo-app-td-01-1a2b3c4d",
  runNumber: 1,
  project: "todo-app",
  issue: "TD-01",
  title: "Show completion time",
  description: "See when a task was finished.",
  acceptance: "- [ ] Completed tasks show their completion time.",
  ui: false,
  repo: "sample-owner/todo-app",
  baseBranch: "staging",
  baseCommit,
  check: "pnpm check",
  git: { name: "Ada Dev", email: "ada@example.test" },
  builder: "claude",
  reviewer: "codex",
  resolver: "claude",
  repairs: 1,
  ...overrides,
});

export type Task = {
  name: string;
  log: string;
  command?: string;
  prompt?: string;
  cwd?: string;
  fresh?: boolean;
  verdict?: boolean;
};

// How a task ends. A builder turn changes files unless `changes` is false; an `edits-<n>` watch
// ends as merged unless the scenario says the builder changed files.
// `commits` is how many commits the builder makes on its own during the turn.
export type TaskOutcome = {
  exit?: number;
  tail?: string;
  error?: string;
  changes?: boolean;
  commits?: number;
  // A watch that finds the PR conflicting with staging, which it only reports.
  conflict?: boolean;
  // ... after the watch saw the PR mergeable.
  cleared?: boolean;
};

// What the person answers at a prompt; the open prompt supplies the gate.
export type Answer = { verb: string; text?: string };

type Event = { type: string; payload: unknown };

export type Scenario = {
  job?: Partial<Job>;
  tasks?: Record<string, TaskOutcome>;
  // The reviewer's verdict, by review name: a pass when absent, no verdict file when null.
  verdicts?: Record<string, unknown>;
  // A person's answers, in order: each answers the prompt open when the run next waits.
  answers?: Answer[];
  // Run object operations that fail once, by method name, with this message.
  failOnce?: Record<string, string>;
  // Run object operations that fail this many times in a row, by method name.
  failTimes?: Record<string, { message: string; times: number }>;
  // What the person typed in the builder tab, for the reviewer's prompt.
  typed?: { at: string; text: string }[];
  // How many commits a turn typed in the builder tab makes while the preview is open.
  previewCommits?: number;
  // How many of the builder's own commits the PR on GitHub already holds; unknown when absent.
  onGithub?: number;
  // The files each check writes, which the run stashes; none when absent.
  stashed?: string[];
  // GitHub's mergeable state at each ask (after every publish); mergeable when absent.
  mergeable?: ("mergeable" | "conflicting" | "unknown")[];
  // What bringing staging into the branch finds; conflicts in src/app.ts when absent.
  bring?: { state: "up-to-date" | "clean" | "conflicted"; files?: string[] };
  // The conflicted files that still hold markers after each resolver turn; none when absent.
  markers?: string[][];
};

// What the fake Run object keeps of a span: its name, and how it ended.
export type SpanRecord = {
  id: string;
  name: string;
  parent?: string;
  error?: string;
  attributes: Record<string, unknown>;
};

export type Outcome = {
  spans: SpanRecord[];
  // ended: the workflow returned. waiting: it waits for an event nothing will send.
  state: "ended" | "waiting";
  waitingFor?: string;
  reports: { status: RunStatus; message: string; prompt?: PromptSpec }[];
  statuses: RunStatus[];
  tasks: Task[];
  steps: string[];
  published: { commit: string; steps: string[]; expectedUrl?: string }[];
  minors: string[][];
  // The commits the resolution made, by their messages.
  committed: string[];
  // The agent each of those commits names in its Co-Authored-By trailer, undefined for none.
  committedBy: (string | undefined)[];
  // The builder holds and releases around each resolution.
  held: string[];
  restored: string[];
  // The guidance the run recorded, in order.
  guidance: string[];
  unusedAnswers: Answer[];
  // Answers the runner refused, with why.
  refused: { answer: Answer; refusal: string }[];
  waited: string[];
};

export const runWorkflow = async (scenario: Scenario = {}): Promise<Outcome> => {
  const payload = job(scenario.job);
  const queue: Event[] = [];
  const refused: Outcome["refused"] = [];
  let prompt: Prompt | null = null;
  const answers = [...(scenario.answers ?? [])];
  const failOnce = { ...scenario.failOnce };
  const failTimes = structuredClone(scenario.failTimes ?? {});
  // The timeouts of the waits that timed out, in order.
  const waited: string[] = [];
  const reports: Outcome["reports"] = [];
  const tasks: Task[] = [];
  const steps: string[] = [];
  const published: Outcome["published"] = [];
  const minors: string[][] = [];
  const restored: string[] = [];
  const committed: string[] = [];
  const committedBy: (string | undefined)[] = [];
  const held: string[] = [];
  const mergeable = [...(scenario.mergeable ?? [])];
  const markers = [...(scenario.markers ?? [])];
  // Turns the person typed in the builder tab.
  let typed = 0;
  const guidance: string[] = [];
  const spans = new Map<string, SpanRecord>();
  let head = payload.baseCommit;
  let dirty = false;
  let commits = 0;
  // The commits the builder made on its own since the last restore.
  let own: string[] = [];
  let idle: (type: string) => void = () => {};
  const stuck = new Promise<string>((resolve) => (idle = resolve));

  const failing = (method: string) => {
    const times = failTimes[method];
    if (times && times.times > 0) {
      times.times -= 1;
      throw new Error(times.message);
    }
    const message = failOnce[method];
    if (message === undefined) return;
    delete failOnce[method];
    throw new Error(message);
  };

  const run = {
    report(status: RunStatus, message: string, spec?: PromptSpec) {
      reports.push(spec ? { status, message, prompt: spec } : { status, message });
      prompt = spec ? { gate: reports.length, ...spec } : null;
    },
    spanStart(
      id: string,
      span: { name: string; parent?: string; attributes?: Record<string, unknown> },
    ) {
      spans.set(id, {
        id,
        name: span.name,
        parent: span.parent,
        attributes: span.attributes ?? {},
      });
    },
    spanEnd(id: string, end: { error?: string; attributes?: Record<string, unknown> }) {
      const span = spans.get(id);
      if (span) {
        const { attributes, ...rest } = end;
        Object.assign(span, rest, { attributes: { ...span.attributes, ...attributes } });
      }
    },
    prepare() {
      failing("prepare");
    },
    startTask(spec: Task) {
      tasks.push(spec);
      const outcome = scenario.tasks?.[spec.name] ?? {};
      const watch = spec.name.startsWith("edits-");
      const edited = watch && outcome.changes === true;
      // The person answers resolve to a PR prompt that offers it: the watch ends with it.
      let resolve = false;
      if (watch && !edited && answers[0]?.verb === "resolve" && prompt) {
        const checked = checkAnswer(openPrompt(prompt, true), { gate: prompt.gate, ...answers[0] });
        if ("resolve" in checked) {
          answers.shift();
          prompt = null;
          resolve = true;
        }
      }
      if (spec.log === "resolver") {
        dirty = outcome.changes ?? true;
      }
      if (spec.log === "builder" || edited) dirty = outcome.changes ?? true;
      if (spec.log === "builder" || edited) {
        for (let i = 0; i < (outcome.commits ?? 0); i += 1) {
          head = String(own.length + 1).padStart(40, "d");
          own.push(head);
        }
      }
      const tail =
        spec.log === "resolver"
          ? (outcome.tail ?? "Resolved it.\nRESOLVED")
          : watch
            ? JSON.stringify({
                outcome: edited
                  ? "edited"
                  : resolve
                    ? "resolve"
                    : outcome.conflict
                      ? "conflict"
                      : "merged",
                ...(outcome.conflict && outcome.cleared ? { cleared: true } : {}),
              })
            : (outcome.tail ?? "");
      const verdicts = scenario.verdicts ?? {};
      const verdict =
        spec.name in verdicts ? verdicts[spec.name] : { verdict: "pass", findings: [] };
      queue.push({
        type: `task-${spec.name}`,
        payload: {
          exit: outcome.exit ?? 0,
          tail,
          error: outcome.error,
          ...(spec.verdict ? { verdict: verdict === null ? null : JSON.stringify(verdict) } : {}),
        },
      });
    },
    recordGuidance(text?: string) {
      if (text?.trim()) guidance.push(text);
    },
    requests() {
      return [
        ...(scenario.typed ?? []),
        ...guidance.map((text, i) => ({ at: `2026-12-03T17:00:0${i}Z`, text })),
      ];
    },
    holdBuilder() {
      held.push("hold");
    },
    releaseBuilder() {
      held.push("release");
    },
    personTurns() {
      return typed;
    },
    mergeable() {
      return mergeable.shift() ?? "mergeable";
    },
    bringInBase() {
      const { state, files = ["src/app.ts"] } = scenario.bring ?? { state: "conflicted" };
      if (state !== "up-to-date") dirty = true;
      return { state, base: "e".repeat(40), files: state === "conflicted" ? files : [] };
    },
    markers() {
      return markers.shift() ?? [];
    },
    commit(message?: string, agent?: string) {
      failing("commit");
      if (message) {
        committed.push(message);
        committedBy.push(agent);
      }
      const changed = dirty;
      if (dirty) {
        commits += 1;
        head = String(commits).padStart(40, "c");
        dirty = false;
      }
      return { commit: head, changed, ahead: head !== payload.baseCommit };
    },
    openPreview() {
      failing("openPreview");
      // A turn the person typed in the builder tab during the preview commits on its own.
      for (let i = 0; i < (scenario.previewCommits ?? 0); i += 1) {
        head = String(own.length + 1).padStart(40, "d");
        own.push(head);
      }
    },
    browserTabs() {
      return { unchecked: false, problem: null, address: "http://localhost:9002" };
    },
    verifyCandidate() {},
    settleAfterCheck(): string[] {
      return scenario.stashed ?? [];
    },
    head() {
      return head;
    },
    moved(from: string) {
      return { head, moved: head !== from, commits: own, onGithub: scenario.onGithub };
    },
    restore(commit: string) {
      restored.push(commit);
      own = [];
      head = commit;
      dirty = false;
    },
    reviewCheckout(name: string) {
      return `/workspace/${name}`;
    },
    publish(commit: string, steps: string[], expectedUrl?: string, minor?: { summary: string }[]) {
      failing("publish");
      published.push({ commit, steps: [...steps], expectedUrl });
      minors.push((minor ?? []).map((finding) => finding.summary));
      // What the person's turn left in the tree stays there after the push.
      return { url: prUrl, commit, pushed: true };
    },
  };

  // Workflow step results are stored as JSON, so callers get a copy, never the object itself.
  const stored = <T>(value: T): T =>
    value === undefined ? value : JSON.parse(JSON.stringify(value));
  const step = {
    async do(name: string, ...rest: unknown[]) {
      // A repeated name would return the first result in a real Workflow.
      if (steps.includes(name)) throw new Error(`Step name used twice: ${name}`);
      steps.push(name);
      const callback = rest.at(-1) as () => unknown;
      return stored(await callback());
    },
    async waitForEvent(name: string, options: { type: string; timeout?: string }) {
      if (steps.includes(name)) throw new Error(`Step name used twice: ${name}`);
      steps.push(name);
      // The person answers the open prompt; a refused answer is dropped, as the run tab would.
      while (answers.length && !queue.some((event) => event.type === options.type)) {
        const answer = answers.shift()!;
        const finishable = canFinish(reports.at(-1)!.status, published.length > 0);
        const checked = checkAnswer(openPrompt(prompt, finishable), {
          gate: prompt?.gate,
          ...answer,
        });
        if ("event" in checked) {
          queue.push(checked.event);
          prompt = null;
        } else if ("refusal" in checked) refused.push({ answer, refusal: checked.refusal });
      }
      const index = queue.findIndex((event) => event.type === options.type);
      // A wait with a short timeout and no answer times out at once, as the time passes; one
      // that waits for good stays waiting.
      if (index === -1 && options.timeout && !options.timeout.startsWith("365")) {
        waited.push(options.timeout);
        throw new Error(`Timed out waiting for ${options.type}`);
      }
      if (index === -1) {
        idle(options.type);
        return new Promise<never>(() => {});
      }
      const [event] = queue.splice(index, 1);
      return { payload: stored(event.payload), type: event.type, timestamp: new Date() };
    },
  };

  const env = { RUN: { getByName: () => run } } as unknown as Env;
  const workflow = new RunWorkflow({} as never, env);
  const event = { payload, timestamp: new Date(), instanceId: payload.runId };
  const result = await Promise.race([
    workflow
      .run(event as WorkflowEvent<Job>, step as unknown as WorkflowStep)
      .then(() => ({ state: "ended" as const })),
    stuck.then((type) => ({ state: "waiting" as const, waitingFor: type })),
  ]);
  return {
    ...result,
    spans: [...spans.values()],
    reports,
    statuses: reports.map((report) => report.status),
    tasks,
    steps,
    published,
    minors,
    committed,
    committedBy,
    held,
    restored,
    guidance,
    unusedAnswers: answers,
    refused,
    waited,
  };
};
