// `ctrl close`: ends an issue's run on its host, then closes the issue, or opens it again.
import type { Issue } from "./approval.ts";
import { resolveHost, saveCodexLogin, type RunHost, type RunnerAnswer } from "./host.ts";
import { bd, resolveProject, type Project } from "./projects.ts";
import { CommandError } from "./process.ts";
import { cannotCollect, notCollected, pullRunSpans } from "./remote-spans.ts";
import { saveRunLogs } from "./run-logs.ts";
import { appendSpans, isTraceable, recordStep, traced } from "./telemetry.ts";
import { parseSpans } from "@orchestrator/run-protocol";
import { warn } from "./output.ts";

// Closes a finished issue: if it was dispatched, its run's sandbox and egress sidecar, its
// runner, and its Herdr workspace, saving a Codex login the runner refreshed; then the
// issue itself in Beads, which can make dependent issues ready. With keepOpen, only the run goes:
// the issue is open again, ready to dispatch anew.
export const closeRun = async (
  projectName: string,
  issueId: string,
  env: NodeJS.ProcessEnv,
  {
    keepOpen = false,
    force = false,
    expectedRunId,
  }: { keepOpen?: boolean; force?: boolean; expectedRunId?: string } = {},
  report: (result: {
    project: string;
    issue: string;
    runId: string | null;
    closed: boolean;
    ready: string[];
  }) => void,
) => {
  const startMs = Date.now();
  const project = resolveProject(projectName, env);
  const [issue] = JSON.parse(bd(project, ["show", issueId, "--json"])) as Issue[];
  // The span goes in the trace of the issue Beads names, whatever spelling was typed.
  const step = { project: projectName, issue: issue.id, name: "close", startMs };
  await traced(env, step, (attributes) =>
    closeOf(project, issue, issueId, env, { keepOpen, force, expectedRunId }, report, (runId) => {
      attributes["or.run.id"] = runId;
    }),
  );
};

// Fetches the run's spans through its runner and appends them as one line of the issue's
// trace.jsonl. Any failure is a warning.
const saveSpans = async (
  host: RunHost,
  runId: string,
  project: string,
  issueId: string,
  env: NodeJS.ProcessEnv,
  reachable: boolean,
) => {
  try {
    if (!reachable) throw new Error("its runner did not answer");
    const answer = await host.call(runId, "GET", `/runs/${runId}/spans`);
    if (answer.status !== 200)
      throw new Error(String(answer.body.error ?? `status ${answer.status}`));
    const spans = parseSpans(answer.body);
    if (spans.length === 0) return;
    if (!isTraceable(project, issueId)) throw new Error(`${project}/${issueId} is not traceable`);
    // A command forwarded from the host that holds the Beads store leaves its trace to that host.
    if (!env.CTRL_NO_TELEMETRY) appendSpans(env, project, issueId, spans);
  } catch (error) {
    warn(`ctrl: could not save the spans of ${runId}: ${(error as Error).message}\n`);
  }
};

const closeOf = async (
  project: Project,
  issue: Issue,
  issueId: string,
  env: NodeJS.ProcessEnv,
  { keepOpen, force, expectedRunId }: { keepOpen: boolean; force: boolean; expectedRunId?: string },
  report: (result: {
    project: string;
    issue: string;
    runId: string | null;
    closed: boolean;
    ready: string[];
  }) => void,
  noteRun: (runId: string) => void,
) => {
  const projectName = project.name;
  if (typeof issue.metadata?.run_id === "string") noteRun(issue.metadata.run_id);
  if (issue.status === "closed") throw new Error(`${issueId} is already closed.`);
  const runId = issue.metadata?.run_id;
  const hostName = issue.metadata?.run_host;
  if (expectedRunId && expectedRunId !== runId) {
    throw new Error(`${issueId} no longer belongs to run ${expectedRunId}.`);
  }
  // A first close that failed in cleanup had verified the run and stopped its runner; the same
  // command, run again, needs no runner.
  const verified = typeof runId === "string" && issue.metadata?.run_verified === runId;
  let cleanUp: (() => Promise<void>) | undefined;
  // A remote run whose spans could not be pulled stays as it is, folder and runner.
  let left = false;
  if (typeof runId === "string" && typeof hostName === "string") {
    const host = resolveHost(hostName, env);
    // A run on another host keeps its spans in its folder there, which closing removes. Pull
    // them first, and leave the folder when they cannot be pulled.
    const remote = host.ssh !== undefined;
    if (remote) {
      const startMs = Date.now();
      try {
        await pullRunSpans(env, host, project.name, issue.id, runId);
      } catch (error) {
        // Spans that cannot be pulled never stop a close. A forced close leaves the run as it is,
        // folder and runner. Otherwise the close goes on, and its last step pulls once more
        // and leaves the folder if that fails too.
        if (force) {
          recordStep(env, project.name, issue.id, notCollected, startMs, {
            "or.run.id": runId,
            "or.run.host": host.name,
          });
          left = true;
        }
        warn(
          `ctrl: ${cannotCollect(host, error)} Closing anyway; ${force ? `its folder stays on ${host.name}, and ctrl trace pulls it when the host answers` : "pulling it again once the run has finished"}.\n`,
        );
      }
    }
    let view: RunnerAnswer | undefined;
    if (!left)
      try {
        view = await host.call(runId, "GET", `/runs/${runId}`);
      } catch (error) {
        // An explicit stop, or a forced close, goes ahead when the runner is unavailable.
        if (!keepOpen && !force && !verified) {
          throw new CommandError(
            `${(error as Error).message}\nIf the PR merged and the run's runner cannot start, close it with --force.`,
            (error as { output?: string }).output,
          );
        }
      }
    if (view?.status === 200) {
      await saveCodexLogin(host, runId);
      // The run's logs go in the issue's telemetry folder on this host before its sandbox goes,
      // after the refreshed Codex login is known, so it is redacted too. A run whose logs
      // cannot be fetched is still closed.
      if (!env.CTRL_NO_TELEMETRY) await saveRunLogs(host, runId, projectName, issue.id, env, true);
      // Finishing verifies the merge and the sandbox; stopping and forcing skip that, and so
      // does a run that ended reviewed (--no-publish), which has no PR to verify.
      const action = keepOpen || force || view.body.status === "reviewed" ? "close" : "finish";
      const closed = await host.call(runId, "POST", `/runs/${runId}/${action}`);
      if (closed.status !== 200) {
        throw new Error(`The runner could not close ${runId}: ${String(closed.body.error)}`);
      }
      // What became of the run's branch on GitHub; a leftover branch never blocks closing.
      if (typeof closed.body.branch === "string") warn(`ctrl: ${closed.body.branch}\n`);
      // The runner stops in cleanup; a retry after a cleanup failure must not need it again.
      bd(project, ["update", issueId, `--set-metadata=run_verified=${runId}`]);
    } else if (!keepOpen && !force && !verified) {
      throw new Error(
        `Could not verify the merge and sandbox of ${runId}. If the PR merged and the runner cannot start, close it with --force.`,
      );
    } else if (!left && !env.CTRL_NO_TELEMETRY) {
      await saveRunLogs(host, runId, projectName, issue.id, env, false);
    }
    // The run's spans go in the issue's trace.jsonl on this host, which holds the Beads store,
    // before the run's runner goes. A run whose spans cannot be fetched is still closed.
    if (!left) await saveSpans(host, runId, projectName, issue.id, env, view?.status === 200);
    const container = view?.body.container;
    if (!left)
      cleanUp = async () => {
        // The run's Herdr workspace closes first, so its tabs, and what they started, stop before
        // the folder goes. A workspace already gone is done.
        const mux = host.mux;
        const workspaceId = issue.metadata?.run_workspace;
        for (const workspace of mux.workspaces()) {
          if (workspaceId ? workspace.id === workspaceId : workspace.label === runId) {
            mux.closeWorkspace(workspace.id);
          }
        }
        // Spans written while the run finished.
        if (remote) {
          const startMs = Date.now();
          try {
            await pullRunSpans(env, host, project.name, issue.id, runId);
          } catch (error) {
            // The run is closed; its folder stays, for `ctrl trace` to pull from later.
            recordStep(env, project.name, issue.id, notCollected, startMs, {
              "or.run.id": runId,
              "or.run.host": host.name,
            });
            throw new Error(`${cannotCollect(host, error)} Its folder stays on ${host.name}.`);
          }
        }
        // Removing the run's folder removes its runtime link, so Nix's garbage collection can
        // delete a runtime no run uses.
        const failures = await host.stop(
          runId,
          typeof container === "string" ? container : undefined,
        );
        // Services that could not be removed fail the close, which keeps the folder they are
        // found by, so the same command can remove them.
        if (failures.length > 0) throw new Error(failures.join("\n"));
      };
  }
  // The issue's Beads update waits for the run's cleanup, so a close that fails partway keeps the
  // run's metadata and can be run again.
  try {
    await cleanUp?.();
  } catch (error) {
    const again = `ctrl close ${projectName} ${issueId}${keepOpen ? " --keep-open" : force ? " --force" : ""}`;
    throw new CommandError(
      `Closing the run ${String(runId)} failed: ${(error as Error).message}\nThe issue keeps its run; run the same command again to finish: ${again}`,
      (error as { output?: string }).output,
    );
  }
  if (keepOpen) {
    bd(project, [
      "update",
      issueId,
      "--status",
      "open",
      "--unset-metadata=run_id",
      "--unset-metadata=run_host",
      "--unset-metadata=run_workspace",
      "--unset-metadata=run_verified",
    ]);
    report({
      project: projectName,
      issue: issueId,
      runId: typeof runId === "string" ? runId : null,
      closed: false,
      ready: [],
    });
    return;
  }
  const readyIds = () =>
    (JSON.parse(bd(project, ["ready", "--label", "approved", "--limit", "0", "--json"])) as Issue[])
      .filter((candidate) => candidate.issue_type !== "epic")
      .map((candidate) => candidate.id);
  const before = new Set(readyIds());
  bd(project, ["close", issueId]);
  // Only the issues this close unblocked, not every ready one.
  const ready = readyIds().filter((id) => !before.has(id));
  report({
    project: projectName,
    issue: issueId,
    runId: typeof runId === "string" ? runId : null,
    closed: true,
    ready,
  });
};
