// A run's logs in the issue's telemetry folder: `run-<n>/` beside trace.jsonl, on the host that
// holds the Beads store. `ctrl close` copies them there before the run's sandbox goes, with every
// known secret value replaced; `ctrl logs` reads them back, or reads a live run's through its
// runner.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { isEnded, type RunView } from "@orchestrator/run-protocol";
import { join, posix } from "node:path";
import type { RunHost } from "./host.ts";
import { isTraceable, issueTelemetryDir, readTrace, redactText } from "./telemetry.ts";
import { warn as note } from "./output.ts";

// n of `run #<n>`: dispatch counted the issue's dispatch spans before its own, so the run's
// number is the place of its dispatch span among them, the latest one when a run ID was reused.
export const runNumberOf = (
  env: NodeJS.ProcessEnv,
  project: string,
  issue: string,
  runId: string,
) => {
  const dispatches = (readTrace(env, project, issue)?.spans ?? [])
    .filter((span) => span.name === "dispatch")
    .toSorted((a, b) => a.startMs - b.startMs);
  const index = dispatches.findLastIndex((span) => span.attributes["or.run.id"] === runId);
  return index >= 0 ? index + 1 : Math.max(1, dispatches.length);
};

// How many runs the issue has dispatched, which is the number of the latest.
export const dispatchCount = (env: NodeJS.ProcessEnv, project: string, issue: string) =>
  (readTrace(env, project, issue)?.spans ?? []).filter((span) => span.name === "dispatch").length;

export const runLogsDir = (env: NodeJS.ProcessEnv, project: string, issue: string, n: number) =>
  join(issueTelemetryDir(env, project, issue), `run-${n}`);

// How long a runner or host has to answer for the logs before ctrl goes on without them.
export const logsDeadlineMs = 60_000;

export type LogFile = { path: string; data: Buffer };

const field = (header: Buffer, from: number, length: number) =>
  header.toString("utf8", from, from + length).replace(/\0.*$/s, "");

const pax = (data: Buffer) => {
  const records = new Map<string, string>();
  for (let at = 0; at < data.length;) {
    const space = data.indexOf(0x20, at);
    const size = Number(data.toString("utf8", at, space));
    if (!(size > 0) || space < 0) break;
    const record = data.toString("utf8", space + 1, at + size - 1);
    const equals = record.indexOf("=");
    records.set(record.slice(0, equals), record.slice(equals + 1));
    at += size;
  }
  return records;
};

// A path that stays inside the folder it is unpacked into.
const safePath = (name: string) => {
  const path = posix.normalize(name).replace(/^(\.\/)+/, "");
  if (!path || path === "." || path.startsWith("/") || path.split("/").includes("..")) return;
  return path;
};

// The regular files of a tar (ustar, GNU, or pax). Directories are implied by the file paths; a
// link or a path that leaves the folder is skipped, whatever the sandbox's tar holds.
export const untar = (tar: Buffer): LogFile[] => {
  if (tar.length < 1024) throw new Error("the logs are not a tar");
  const files: LogFile[] = [];
  let longName: string | undefined;
  let paxPath: string | undefined;
  for (let at = 0; at + 512 <= tar.length;) {
    const header = tar.subarray(at, at + 512);
    if (header.every((byte) => byte === 0)) break;
    const size = parseInt(field(header, 124, 12).trim() || "0", 8);
    const type = String.fromCharCode(header[156] || 0x30);
    if (at + 512 + size > tar.length) throw new Error("the logs tar is cut short");
    const data = tar.subarray(at + 512, at + 512 + size);
    at += 512 + Math.ceil(size / 512) * 512;
    if (!Number.isFinite(size)) throw new Error("the logs are not a tar");
    if (type === "L") longName = data.toString("utf8").replace(/\0.*$/s, "");
    else if (type === "x") paxPath = pax(data).get("path");
    else {
      const prefix = field(header, 345, 155);
      const name = longName ?? paxPath ?? `${prefix ? `${prefix}/` : ""}${field(header, 0, 100)}`;
      longName = paxPath = undefined;
      const path = type === "0" || type === "7" ? safePath(name) : undefined;
      if (path) files.push({ path, data: Buffer.from(data) });
    }
  }
  return files;
};

// Writes the files into `dir`, every secret value replaced. Other files already there stay.
export const writeLogs = (env: NodeJS.ProcessEnv, dir: string, files: LogFile[]) => {
  for (const { path, data } of files) {
    const target = join(dir, path);
    mkdirSync(join(target, ".."), { recursive: true, mode: 0o700 });
    writeFileSync(target, redactText(env, data.toString("utf8")), { mode: 0o600 });
  }
};

// Copies the run's logs from its runner and its folder on the host into the issue's `run-<n>/`
// folder here. Whatever cannot be fetched is a warning, never an error: the run is closed
// anyway. `reachable` is false when the run's runner did not answer.
export const saveRunLogs = async (
  host: RunHost,
  runId: string,
  project: string,
  issue: string,
  env: NodeJS.ProcessEnv,
  reachable: boolean,
) => {
  const warn = (what: string, error: unknown) =>
    note(`ctrl: could not save the ${what} of ${runId}: ${(error as Error).message}\n`);
  if (!isTraceable(project, issue))
    return warn("logs", new Error(`${project}/${issue} is not traceable`));
  const files: LogFile[] = [];
  try {
    if (!reachable) throw new Error("its runner did not answer");
    files.push(
      ...(await host.logs(runId)).map(({ path, text }) => ({ path, data: Buffer.from(text) })),
    );
  } catch (error) {
    warn("logs", error);
  }
  try {
    const log = await host.workerdLog(runId);
    if (log) files.push({ path: "workerd.log", data: Buffer.from(log) });
  } catch (error) {
    warn("workerd log", error);
  }
  if (files.length === 0) return;
  try {
    writeLogs(env, runLogsDir(env, project, issue, runNumberOf(env, project, issue, runId)), files);
  } catch (error) {
    warn("logs", error);
  }
};

// The run numbers that have a logs folder, ascending.
export const savedRuns = (env: NodeJS.ProcessEnv, project: string, issue: string) => {
  try {
    return readdirSync(issueTelemetryDir(env, project, issue))
      .flatMap((name) => /^run-([1-9][0-9]*)$/.exec(name)?.[1] ?? [])
      .map(Number)
      .toSorted((a, b) => a - b);
  } catch {
    return [];
  }
};

// A run's log files by path: `workerd.log`, `<tab>.log`, `tasks/<name>.log`, `sessions/…`.
export type Logs = Map<string, string>;

const readFolder = (dir: string, below = ""): [string, string][] =>
  readdirSync(join(dir, below), { withFileTypes: true }).flatMap((entry) => {
    const path = below ? `${below}/${entry.name}` : entry.name;
    return entry.isDirectory()
      ? readFolder(dir, path)
      : [[path, readFileSync(join(dir, path), "utf8")] as [string, string]];
  });

// The logs saved for run n of the issue, or undefined when it has no folder.
export const savedLogs = (
  env: NodeJS.ProcessEnv,
  project: string,
  issue: string,
  n: number,
): Logs | undefined =>
  savedRuns(env, project, issue).includes(n)
    ? new Map(readFolder(runLogsDir(env, project, issue, n)))
    : undefined;

// The logs of a live run, read through its runner and its folder on its host, redacted as they
// are when saved.
export const liveLogs = async (
  host: RunHost,
  runId: string,
  env: NodeJS.ProcessEnv,
): Promise<Logs> => {
  const logs: Logs = new Map((await host.logs(runId)).map(({ path, text }) => [path, text]));
  const workerd = await host.workerdLog(runId).catch(() => "");
  if (workerd) logs.set("workerd.log", redactText(env, workerd));
  return logs;
};

const taskFile = (task: string) => `tasks/${task}.log`;

// What `ctrl logs` prints: each file under a heading, or one task's output alone.
export const renderLogs = (logs: Logs, task?: string) => {
  if (task !== undefined) {
    const output = logs.get(taskFile(task));
    if (output === undefined) {
      const tasks = [...logs.keys()].flatMap((path) => /^tasks\/(.+)\.log$/.exec(path)?.[1] ?? []);
      throw new Error(`No task ${task} in the logs. Tasks: ${tasks.sort().join(", ") || "none"}.`);
    }
    return output;
  }
  return [...logs.entries()]
    .toSorted(([a], [b]) => a.localeCompare(b))
    .map(([path, text]) => `==> ${path} <==\n${text}`)
    .join("\n");
};

// Prints a live run's logs as they grow, until the run ends or its runner stops answering.
export const followLogs = async (
  host: RunHost,
  runId: string,
  env: NodeJS.ProcessEnv,
  write: (text: string) => void,
  task?: string,
) => {
  const shown = new Map<string, number>();
  let last: string | undefined;
  const flush = async () => {
    const logs = await liveLogs(host, runId, env);
    for (const [path, text] of [...logs.entries()].toSorted(([a], [b]) => a.localeCompare(b))) {
      if (task !== undefined && path !== taskFile(task)) continue;
      const before = shown.get(path) ?? 0;
      if (text.length <= before) continue;
      if (task === undefined && last !== path)
        write(`${last === undefined ? "" : "\n"}==> ${path} <==\n`);
      write(text.slice(before));
      shown.set(path, text.length);
      last = path;
    }
  };
  const interval = Number(env.CTRL_LOGS_POLL_MS) || 2000;
  let polled = false;
  for (;;) {
    try {
      await flush();
      polled = true;
      const view = await host.call(runId, "GET", `/runs/${runId}`);
      if (view.status !== 200 || isEnded((view.body as unknown as RunView).status)) {
        await flush().catch(() => {});
        return;
      }
    } catch (error) {
      // A runner that never answered is an error; one that went away means the run was closed.
      if (!polled) throw error;
      return;
    }
    await sleep(interval);
  }
};
