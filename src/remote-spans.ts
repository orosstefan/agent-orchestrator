// Bringing the spans a run on another host recorded in its folder there into the issue's trace,
// which is on the machine that holds the project's Beads store.
import { SshFailure, resolveHost, type RunHost } from "./host.ts";
import { type Trace, mergeSpans, readTrace, recordStep } from "./telemetry.ts";

export const notCollected = "remote telemetry not collected";
export const collected = "remote telemetry collected";

// Pulls the run's spans from its host and merges those the trace lacks. Returns how many it added.
// A host that cannot be reached throws, with the run's folder untouched.
export const pullRunSpans = async (
  env: NodeJS.ProcessEnv,
  host: RunHost,
  project: string,
  issue: string,
  runId: string,
) => mergeSpans(env, project, issue, await host.spans(runId));

// The message of a close that cannot collect a remote run's spans, for plain close.
export const cannotCollect = (host: RunHost, error: unknown) =>
  error instanceof SshFailure
    ? `Cannot reach ${host.name} to collect the run's telemetry; retry when it is back.`
    : `Cannot collect the run's telemetry from ${host.name}: ${(error as Error).message}`;

const marked = (trace: NonNullable<Trace>, name: string) =>
  new Map(
    trace.spans
      .filter((span) => span.name === name && typeof span.attributes["or.run.id"] === "string")
      .map((span) => [String(span.attributes["or.run.id"]), span]),
  );

// Pulls the runs a forced close left uncollected, once their hosts answer. A host that does not
// answer is left for the next time. Returns the notes to print about hosts that did not.
export const pullPending = async (
  env: NodeJS.ProcessEnv,
  project: string,
  issue: string,
  resolve: (name: string) => RunHost = (name) => resolveHost(name, env),
) => {
  const notes: string[] = [];
  const trace = readTrace(env, project, issue);
  if (!trace) return notes;
  const done = marked(trace, collected);
  for (const [runId, span] of marked(trace, notCollected)) {
    if (done.has(runId)) continue;
    const hostName = String(span.attributes["or.run.host"] ?? "");
    const startMs = Date.now();
    try {
      await pullRunSpans(env, resolve(hostName), project, issue, runId);
      recordStep(env, project, issue, collected, startMs, {
        "or.run.id": runId,
        "or.run.host": hostName,
      });
    } catch (error) {
      notes.push(`Could not collect ${runId} from ${hostName}: ${(error as Error).message}`);
    }
  }
  return notes;
};
