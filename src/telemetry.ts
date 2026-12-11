// An issue's trace on disk: `$XDG_STATE_HOME/orchestrator/telemetry/<project>/<issue>/
// trace.jsonl`, one OTLP JSON TracesData line per span, appended when the span ends. The span
// format is the run protocol's; the files are ctrl's.
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  writeSync,
} from "node:fs";
import { AsyncLocalStorage } from "node:async_hooks";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { lastLines } from "./process.ts";
import { runFolder, runnerDirFor } from "./run-host.ts";
import {
  type Attributes,
  type Secret,
  type Span,
  codexSecrets,
  knownSecrets,
  parseSpans,
  randomSpanId,
  redact,
  redactSpan,
  serializeSpans,
  traceIdFor,
} from "@orchestrator/run-protocol";
import { warn } from "./output.ts";

const projectSlug = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const issueId = /^[a-zA-Z0-9][a-zA-Z0-9_-]*-[a-zA-Z0-9]+(?:\.[0-9]+)*$/;

// Whether the names are safe to use as folder names.
export const isTraceable = (project: string, issue: string) =>
  projectSlug.test(project) && issueId.test(issue);

export const issueTelemetryDir = (env: NodeJS.ProcessEnv, project: string, issue: string) => {
  if (!isTraceable(project, issue)) {
    throw new Error(`${project}/${issue} is not a project and issue ID.`);
  }
  return join(
    env.XDG_STATE_HOME?.trim() || join(env.HOME?.trim() || homedir(), ".local", "state"),
    "orchestrator",
    "telemetry",
    project,
    issue,
  );
};

const traceFile = (env: NodeJS.ProcessEnv, project: string, issue: string) =>
  join(issueTelemetryDir(env, project, issue), "trace.jsonl");

// What one running ctrl command keeps: the secrets it loaded beyond its environment, and what it
// learned for its error span, if it fails: the issue, when the arguments did not name it, and
// attributes such as the run ID. ctrl runs one command per process; a test that runs several in
// one process runs each in a context of its own.
type CommandState = {
  loaded: Secret[];
  secretSource?: () => void;
  issue?: { project: string; issue: string };
  attributes: Attributes;
};
const processState: CommandState = { loaded: [], attributes: {} };
const commandState = new AsyncLocalStorage<CommandState>();
const state = () => commandState.getStore() ?? processState;

// Runs a ctrl command in a state of its own.
export const inCommand = <T>(run: () => T) => commandState.run({ loaded: [], attributes: {} }, run);

// Secrets the command loaded beyond its environment, such as the GitHub token from SOPS.
export const noteSecret = (name: string, value: string) => {
  if (!value) return;
  state().loaded.push(...(name === "CODEX_AUTH_JSON" ? codexSecrets(value) : [{ name, value }]));
};

// Secrets the orchestrator keeps in SOPS, loaded before the command's first span is written: any
// span's attributes can hold one, as a draft's title can, and an error's raw output can too.
export const setSecretSource = (load: () => void) => {
  state().secretSource = load;
};

// Appends one span as one line, in one O_APPEND write. A file that is not empty and does not end
// with a newline, after a crash mid-write, gets one first, so a torn line does not join the
// span. Only the owner can read the files: they hold raw error output.
//
// Known limit, not to be fixed: two processes appending to the same trace.jsonl at the same
// moment can, in theory, join lines after a short write. One small O_APPEND write on a local
// disk is not cut short in practice; torn lines come from crashes, and `ctrl trace` already
// skips them.
export const appendSpan = (env: NodeJS.ProcessEnv, project: string, issue: string, span: Span) =>
  appendSpans(env, project, issue, [span]);

// The same for several spans, as one TracesData line: a run's spans, saved when it closes.
export const appendSpans = (
  env: NodeJS.ProcessEnv,
  project: string,
  issue: string,
  spans: Span[],
) => {
  mkdirSync(issueTelemetryDir(env, project, issue), { recursive: true, mode: 0o700 });
  appendLine(env, traceFile(env, project, issue), spans);
};

// The secrets this machine knows, loading those SOPS holds on first use.
const currentSecrets = (env: NodeJS.ProcessEnv) => {
  const current = state();
  if (current.secretSource) {
    const load = current.secretSource;
    current.secretSource = undefined;
    load();
  }
  return [...knownSecrets(env), ...current.loaded];
};

// The text with every secret this machine knows replaced, for logs copied into the telemetry.
export const redactText = (env: NodeJS.ProcessEnv, text: string) =>
  redact(text, currentSecrets(env));

// Redacts the span with the secrets this machine knows, and appends it to `file`.
const appendLine = (env: NodeJS.ProcessEnv, file: string, spans: Span[]) => {
  const secrets = currentSecrets(env);
  const line = `${serializeSpans(spans.map((span) => redactSpan(span, secrets)))}\n`;
  const fd = openSync(file, constants.O_RDWR | constants.O_APPEND | constants.O_CREAT, 0o600);
  try {
    const { size } = fstatSync(fd);
    const last = Buffer.alloc(1);
    const torn = size > 0 && readSync(fd, last, 0, 1, size - 1) === 1 && last[0] !== 0x0a;
    const bytes = Buffer.from(torn ? `\n${line}` : line);
    if (writeSync(fd, bytes) !== bytes.length) throw new Error("could not write the whole span");
  } finally {
    closeSync(fd);
  }
};

// Where the spans of a run whose trace another machine holds are kept, on the machine that runs
// it: `spans.jsonl` in the run's folder. The folder outlives reboots and workerd.
const runSpansFile = (env: NodeJS.ProcessEnv, runId: string) =>
  join(runFolder(runnerDirFor(env.HOME?.trim() || homedir(), env), runId).dir, "spans.jsonl");

// Appends a span to the run's folder on this host, redacted with this host's own secrets. A run
// whose folder is gone has nowhere to keep it.
const appendRunSpan = (env: NodeJS.ProcessEnv, runId: string, span: Span) => {
  const file = runSpansFile(env, runId);
  if (!existsSync(dirname(file))) return;
  appendLine(env, file, [span]);
};

// The spans recorded in a run's folder on this host, as `ctrl host spans` prints them: the
// TracesData lines, as they are in the file.
export const readRunSpanLines = (env: NodeJS.ProcessEnv, runId: string): unknown[] => {
  let text: string;
  try {
    text = readFileSync(runSpansFile(env, runId), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  return parseLines(text).lines;
};

// The lines of a span file that are complete JSON with spans in them; the rest are counted.
const parseLines = (text: string) => {
  const lines: unknown[] = [];
  const spans: Span[] = [];
  let skipped = 0;
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      const parsed = JSON.parse(line);
      spans.push(...parseSpans(parsed));
      lines.push(parsed);
    } catch {
      skipped += 1;
    }
  }
  return { lines, spans, skipped };
};

export type Trace = { spans: Span[]; skipped: number } | undefined;

// The spans of the issue's trace.jsonl, or undefined when it has none. A line that is not
// complete JSON, as a crash mid-write leaves, is counted, not read.
export const readTrace = (env: NodeJS.ProcessEnv, project: string, issue: string): Trace => {
  let text: string;
  try {
    text = readFileSync(traceFile(env, project, issue), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  const { spans, skipped } = parseLines(text);
  return spans.length === 0 && skipped === 0 ? undefined : { spans, skipped };
};

// Adds spans pulled from another host to the issue's trace, except those already in it, by span
// ID. Returns how many it added.
export const mergeSpans = (
  env: NodeJS.ProcessEnv,
  project: string,
  issue: string,
  spans: Span[],
) => {
  const known = new Set(readTrace(env, project, issue)?.spans.map((span) => span.spanId));
  let added = 0;
  for (const span of spans) {
    if (known.has(span.spanId)) continue;
    known.add(span.spanId);
    appendSpan(env, project, issue, span);
    added += 1;
  }
  return added;
};

const write = (env: NodeJS.ProcessEnv, span: Span, project: string, issue: string) => {
  try {
    // On a host that runs a run for another machine's Beads store, the span goes in the run's
    // folder here, for that machine to pull.
    if (env.CTRL_SPANS_IN_RUN) {
      const runId = span.attributes["or.run.id"];
      if (typeof runId === "string") appendRunSpan(env, runId, span);
    } else appendSpan(env, project, issue, span);
  } catch (error) {
    warn(`ctrl: could not write telemetry: ${(error as Error).message}\n`);
  }
};

const errorSpan = (base: Span, error: unknown): Span => {
  const message = error instanceof Error ? error.message : String(error);
  const output = error instanceof Error ? (error as { output?: unknown }).output : undefined;
  const now = Date.now();
  return {
    ...base,
    endMs: now,
    error: message,
    events: [
      {
        name: "exception",
        timeMs: now,
        attributes: {
          "exception.message": message,
          ...(typeof output === "string" && output ? { "or.output.tail": lastLines(output) } : {}),
        },
      },
    ],
  };
};

const newSpan = (
  project: string,
  issue: string,
  name: string,
  attributes: Attributes,
  startMs = Date.now(),
): Span => ({
  traceId: traceIdFor(project, issue),
  spanId: randomSpanId(),
  name,
  startMs,
  endMs: Date.now(),
  attributes: { "or.project": project, "or.issue.id": issue, ...attributes },
});

// Records a step that finished, from `startMs`.
export const recordStep = (
  env: NodeJS.ProcessEnv,
  project: string,
  issue: string,
  name: string,
  startMs: number,
  attributes: Attributes = {},
) => write(env, newSpan(project, issue, name, attributes, startMs), project, issue);

// Records an error that the command catches and carries on from, so the recorder around the
// command never sees it, as one child's failure in an epic's dispatch. An error the command
// throws is the recorder's, never this function's.
export const recordFailure = (
  env: NodeJS.ProcessEnv,
  project: string,
  issue: string,
  name: string,
  startMs: number,
  error: unknown,
  attributes: Attributes = {},
) => {
  if (!isTraceable(project, issue)) return;
  write(env, errorSpan(newSpan(project, issue, name, attributes, startMs), error), project, issue);
};

// `own` makes a step that fails write its own error span, for a step whose error the command
// catches, so the command's recorder never sees it.
type Step = { project: string; issue: string; name: string; startMs?: number; own?: boolean };

// Names the issue the command acts on, once it is known, as `ctrl draft` learns it from Beads.
export const noteIssue = (project: string, issue: string) => {
  state().issue = { project, issue };
};

export type Target = { project: string; issue: string };

// Runs a ctrl command that acts on an issue, the one recorder of its errors. As soon as the
// issue is known, from `target` (given, or looked up when the command fails, for a run command
// that knows only its run) or from `noteIssue`, any error the command throws is written as one
// error span named after the command, with the output tail its error carries, and thrown on.
// An error before the issue is known is not recorded. Nothing else records an error the command
// throws, and a span that cannot be written never hides the error.
export const recordingErrors = async <T>(
  env: NodeJS.ProcessEnv,
  name: string,
  target: Target | undefined | (() => Target | undefined | Promise<Target | undefined>),
  run: () => T | Promise<T>,
): Promise<T> => {
  const startMs = Date.now();
  const command = state();
  command.issue = typeof target === "object" ? target : undefined;
  command.attributes = {};
  try {
    return await run();
  } catch (error) {
    // An error the execution host recorded, where it happened, is not recorded again here.
    if ((error as { recordedOnHost?: boolean }).recordedOnHost) throw error;
    try {
      const known = command.issue ?? (typeof target === "function" ? await target() : undefined);
      if (known) {
        recordFailure(env, known.project, known.issue, name, startMs, error, command.attributes);
      }
    } catch {
      // The command's own error is the one to report.
    }
    throw error;
  }
};

// Adds to the error span of the command that is running, as a step that learned the run ID does.
export const noteAttributes = (attributes: Attributes) => {
  Object.assign(state().attributes, attributes);
};

// Runs a ctrl step on an issue and writes its span when it ends. The step can add to the span's
// attributes, as dispatch adds the run ID. A step that throws writes no span of its own, unless
// it is `own`: the command's recorder writes the error.
export const traced = async <T>(
  env: NodeJS.ProcessEnv,
  step: Step,
  run: (attributes: Attributes) => T | Promise<T>,
): Promise<T> => {
  const startMs = step.startMs ?? Date.now();
  const attributes: Attributes = {};
  try {
    const result = await run(attributes);
    recordStep(env, step.project, step.issue, step.name, startMs, attributes);
    return result;
  } catch (error) {
    if (step.own)
      recordFailure(env, step.project, step.issue, step.name, startMs, error, attributes);
    else noteAttributes(attributes);
    throw error;
  }
};

// The same for a step that does not wait.
export const tracedSync = <T>(
  env: NodeJS.ProcessEnv,
  step: Step,
  run: (attributes: Attributes) => T,
): T => {
  const startMs = step.startMs ?? Date.now();
  const attributes: Attributes = {};
  try {
    const result = run(attributes);
    recordStep(env, step.project, step.issue, step.name, startMs, attributes);
    return result;
  } catch (error) {
    if (step.own)
      recordFailure(env, step.project, step.issue, step.name, startMs, error, attributes);
    else noteAttributes(attributes);
    throw error;
  }
};
