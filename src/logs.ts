// `ctrl logs`: a run's logs. A live run's come through its runner, a closed run's from the
// `run-<n>/` folder `ctrl close` saved in the issue's telemetry folder.
import type { Issue } from "./approval.ts";
import { resolveHost } from "./host.ts";
import { bd, resolveProject } from "./projects.ts";
import {
  dispatchCount,
  followLogs,
  liveLogs,
  renderLogs,
  runNumberOf,
  savedLogs,
  savedRuns,
} from "./run-logs.ts";

export type LogsOptions = { run?: number; task?: string; follow: boolean };

export const printLogs = async (
  projectName: string,
  issueId: string,
  options: LogsOptions,
  env: NodeJS.ProcessEnv,
  write: (text: string) => void,
) => {
  // The issue's live run, if it has one. The store may lack the issue; saved logs still print.
  let live: { runId: string; hostName: string; n: number } | undefined;
  // Beads' spelling of the issue is the one the trace and the archive use.
  let id = issueId;
  try {
    const [issue] = JSON.parse(
      bd(resolveProject(projectName, env), ["show", issueId, "--json"]),
    ) as Issue[];
    if (issue?.id) id = issue.id;
    const { run_id: runId, run_host: hostName } = issue?.metadata ?? {};
    if (issue?.status !== "closed" && typeof runId === "string" && typeof hostName === "string") {
      live = { runId, hostName, n: runNumberOf(env, projectName, id, runId) };
    }
  } catch {
    // Saved logs only.
  }
  const saved = savedRuns(env, projectName, id);
  // The latest run is the issue's latest dispatch, even when its logs were not saved.
  const n = options.run ?? Math.max(live?.n ?? 0, dispatchCount(env, projectName, id), ...saved);
  if (n === 0) throw new Error(`No logs for ${issueId} yet.`);
  if (live && n === live.n) {
    const host = resolveHost(live.hostName, env);
    if (options.follow) return followLogs(host, live.runId, env, write, options.task);
    write(
      `${renderLogs(await liveLogs(host, live.runId, env), options.task).replace(/\n?$/, "\n")}`,
    );
    return;
  }
  if (options.follow) {
    throw new Error(`Run ${n} of ${issueId} is closed; --follow streams only a live run.`);
  }
  const logs = savedLogs(env, projectName, id, n);
  if (!logs) {
    throw new Error(
      `No logs for run ${n} of ${issueId}${saved.length ? `; saved runs: ${saved.join(", ")}` : ""}.`,
    );
  }
  write(renderLogs(logs, options.task).replace(/\n?$/, "\n"));
};
