// `ctrl trace`: an issue's spans as a timeline.
import { parseSpans, type Span } from "@orchestrator/run-protocol";
import type { Issue } from "./approval.ts";
import { resolveHost } from "./host.ts";
import type { Trace } from "./telemetry.ts";

// The spans of the issue's live run, read through its runner, or a note on why they are not
// shown. An issue without a run, or a closed one, has none and no note.
export const liveSpans = async (
  issue: Pick<Issue, "status" | "metadata">,
  env: NodeJS.ProcessEnv,
): Promise<{ spans: Span[]; note?: string }> => {
  const runId = issue.metadata?.run_id;
  const hostName = issue.metadata?.run_host;
  if (issue.status === "closed" || typeof runId !== "string" || typeof hostName !== "string") {
    return { spans: [] };
  }
  try {
    const answer = await resolveHost(hostName, env).call(runId, "GET", `/runs/${runId}/spans`);
    if (answer.status !== 200)
      throw new Error(String(answer.body.error ?? `status ${answer.status}`));
    return { spans: parseSpans(answer.body) };
  } catch (error) {
    return {
      spans: [],
      note: `Live run ${runId} on ${hostName} not shown, showing saved spans only: ${(error as Error).message}`,
    };
  }
};

// The saved and live spans together. A span in both, as a run's spans saved by a close that then
// failed, is the saved one. The key includes the start time: a redone issue can reuse a run ID.
export const combineSpans = (saved: Span[], live: Span[]) => [
  ...new Map(
    [...live, ...saved].map((span) => [`${span.spanId}:${span.startMs}`, span] as const),
  ).values(),
];

const pad2 = (n: number) => String(n).padStart(2, "0");

export const formatDuration = (ms: number) => {
  const seconds = Math.max(0, ms) / 1000;
  if (Math.round(seconds * 10) / 10 < 60) return `${seconds.toFixed(1)}s`;
  const whole = Math.round(seconds);
  const hours = Math.floor(whole / 3600);
  const minutes = Math.floor((whole % 3600) / 60);
  return hours > 0
    ? `${hours}h${pad2(minutes)}m${pad2(whole % 60)}s`
    : `${minutes}m${pad2(whole % 60)}s`;
};

const clock = (ms: number) => {
  const date = new Date(ms);
  return `${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())}`;
};

const thousands = (n: number) => (n >= 1000 ? `${Math.round(n / 1000)}k` : String(n));

// A task's CPU time and peak memory, which count the whole container.
const resources = (a: Span["attributes"]) => {
  const parts: string[] = [];
  if (typeof a["or.cpu.seconds"] === "number") parts.push(`cpu ${a["or.cpu.seconds"].toFixed(1)}s`);
  if (typeof a["or.memory.peak_bytes"] === "number") {
    parts.push(`mem ${Math.round(a["or.memory.peak_bytes"] / 2 ** 20)} MB`);
  }
  return parts.join(" · ");
};

const detail = (span: Span) => {
  const used = resources(span.attributes);
  const text = describe(span);
  return used ? (text ? `${text} · ${used}` : used) : text;
};

const describe = (span: Span) => {
  const a = span.attributes;
  // The runner's own retry of a failed operation: which, after how long, and how it ended.
  if (span.name === "automatic retry" && typeof a["or.retry.attempt"] === "number") {
    const which = `attempt ${a["or.retry.attempt"]} after ${a["or.retry.delay_s"]} s`;
    return span.error !== undefined ? `${which} · ERROR ${span.error}` : `${which} · succeeded`;
  }
  if (span.error !== undefined) return `ERROR ${span.error}`;
  if (typeof a["or.dispatch.held_back"] === "string")
    return `held back: ${a["or.dispatch.held_back"]}`;
  if (span.name === "dispatch" && typeof a["or.run.id"] === "string") {
    return `run ${a["or.run.id"]}`;
  }
  if (typeof a["gen_ai.request.model"] === "string") {
    const tokens =
      typeof a["gen_ai.usage.input_tokens"] === "number"
        ? ` · ${thousands(Number(a["gen_ai.usage.input_tokens"]))} in / ${thousands(Number(a["gen_ai.usage.output_tokens"] ?? 0))} out`
        : "";
    return `${a["gen_ai.request.model"]}${tokens}`;
  }
  if (typeof a["or.answer"] === "string") return a["or.answer"];
  if (span.name === "sandbox limits" && typeof a["or.limits.cpus"] === "number") {
    return `${a["or.limits.cpus"]} CPUs · ${Math.round(Number(a["or.limits.memory_bytes"]) / 2 ** 20)} MiB · OR_CPUS=${a["or.limits.or_cpus"]}`;
  }
  return "";
};

// One line each, whatever the text holds.
// Control characters, which could move the cursor or restyle the terminal, become spaces.
const oneLine = (text: string) =>
  // oxlint-disable-next-line no-control-regex
  text.replace(/[\u0000-\u001f\u007f-\u009f\s]+/g, " ").trim();

// The header, one line per span in start order, each indented under its parent, and a note
// for lines that were not complete JSON.
export const formatTrace = (
  issue: string,
  title: string,
  trace: NonNullable<Trace>,
  notes: string[] = [],
) => {
  const byId = new Map(trace.spans.map((span) => [span.spanId, span]));
  const depthOf = (span: Span) => {
    let depth = 0;
    for (
      let parent = byId.get(span.parentSpanId ?? "");
      parent && depth < byId.size;
      parent = byId.get(parent.parentSpanId ?? "")
    ) {
      depth += 1;
    }
    return depth;
  };
  const rows = trace.spans
    .map((span) => ({ span, depth: depthOf(span) }))
    .toSorted((a, b) => a.span.startMs - b.span.startMs || a.depth - b.depth);
  const lines = [oneLine(title ? `${issue} · ${title}` : issue)];
  for (const { span, depth } of rows) {
    const name = `${"  ".repeat(depth)}${oneLine(span.name)}`.padEnd(30);
    const duration = formatDuration(span.endMs - span.startMs).padEnd(8);
    lines.push(`${clock(span.startMs)}  ${name}${duration}${oneLine(detail(span))}`.trimEnd());
  }
  if (trace.skipped > 0) {
    lines.push(
      "",
      `Skipped ${trace.skipped} line${trace.skipped === 1 ? "" : "s"} of trace.jsonl that ${trace.skipped === 1 ? "was" : "were"} not complete JSON.`,
    );
  }
  if (notes.length > 0) lines.push("", ...notes.map(oneLine));
  return lines.join("\n");
};
