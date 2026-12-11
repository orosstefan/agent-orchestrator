// `ctrl dispatch`: sends an approved, ready issue, or an epic's ready children, to a runner on a
// host, each in its own Herdr workspace.
import {
  agents,
  runIdFor,
  stagingBranch,
  submissionLimit,
  type Agent,
  type Attributes,
  type Submission,
} from "@orchestrator/run-protocol";
import { approvalStatus, fingerprint, type Issue } from "./approval.ts";
import { fetchBranch, originRepo } from "./github.ts";
import { checkHost, failures, macHerdrVersion, notReady } from "./host-check.ts";
import { orchestratorRoot, quote, type Host, type RunHost } from "./host.ts";
import { runFolder } from "./run-host.ts";
import { devContainerFile, parseJsonc, previewSetting } from "./dev-container.ts";
import { run, runBuffer } from "./process.ts";
import { pickRuntime, runnerToken, type Runtime } from "./runtime.ts";
import { readTrace, traced } from "./telemetry.ts";
import { maxRuns } from "./limits.ts";
import { bd, ensureRunStatuses, resolveProject, type Project } from "./projects.ts";

// The runner's commands come from the project's package.json scripts: `check` to verify and
// `dev` for previews, run as they are. A UI run's builder starts `dev` in the sandbox and opens
// the app in the run's browser, which the person watches through the viewer.
const commands = {
  install: "pnpm install",
  check: "pnpm check",
  dev: { command: "pnpm dev" },
};

const git = (project: Project, args: string[]) =>
  run("git", args, {
    cwd: project.cwd,
    env: project.env,
    what: `git ${args.join(" ")}`,
  }).stdout.trim();

// The project's git identity on this machine: the effective user.name and user.email in its
// repository, global configuration included. A missing one refuses the dispatch.
export const gitIdentity = (project: Project) => {
  const read = (key: "name" | "email") =>
    run("git", ["config", "--get", `user.${key}`], {
      cwd: project.cwd,
      env: project.env,
      allowFailure: true,
    }).stdout.trim();
  const name = read("name");
  const email = read("email");
  for (const [key, value] of [
    ["name", name],
    ["email", email],
  ]) {
    if (!value) {
      throw new Error(
        `${project.name}'s git configuration has no user.${key}, which run commits are authored with. Set it with: git -C ${quote(project.cwd)} config user.${key} "<${key === "name" ? "Your Name" : "you@example.com"}>"`,
      );
    }
  }
  return { name, email };
};

const mib = (bytes: number) => (bytes / 2 ** 20).toFixed(1);

// The base snapshot: a git pack of `commit` and the objects of its tree, without its ancestors,
// which the sandbox checks out as a shallow repository. Git's bundle format cannot carry a shallow
// history, so the base travels as a plain pack.
const packOf = (project: Project, commit: string) => {
  const objects = git(project, ["rev-list", "--objects", "--no-walk", commit]);
  return runBuffer("git", ["pack-objects", "-q", "--stdout"], {
    cwd: project.cwd,
    env: project.env,
    input: Buffer.from(`${objects}\n`),
    what: "git pack-objects",
  }).stdout;
};

// A run's base: the project's GitHub repository, its base branch's commit on GitHub, and the
// snapshot of that commit as a pack.
export const githubBase = (project: Project, branch: string, env: NodeJS.ProcessEnv) => {
  const repo = originRepo(project.cwd, project.env);
  const baseCommit = fetchBranch(project.cwd, project.env, repo, branch, runnerToken(env));
  return { repo, baseCommit, pack: packOf(project, baseCommit) };
};

// A run's base from a commit of the project's own repository, for a run that starts from it
// instead of from staging on GitHub. The commit must be there already; nothing is fetched.
export const localBase = (project: Project, commit: string) => {
  const resolved = run("git", ["rev-parse", "--verify", "--quiet", `${commit}^{commit}`], {
    cwd: project.cwd,
    env: project.env,
    allowFailure: true,
  });
  if (resolved.status !== 0)
    throw new Error(`--base ${commit} is not a commit in ${project.name}'s repository.`);
  const baseCommit = resolved.stdout.trim();
  return {
    repo: originRepo(project.cwd, project.env),
    baseCommit,
    pack: packOf(project, baseCommit),
  };
};

// The recipe's device preview at the base commit: customizations.orchestrator.preview of its
// devcontainer.json. A project without the file or the setting has none. A setting that is not
// accepted refuses the dispatch, naming the field; a file that does not parse is left to the
// run's workerd tab, which reports it as before.
export const previewAt = (project: Project, commit: string) => {
  const shown = run("git", ["show", `${commit}:${devContainerFile}`], {
    cwd: project.cwd,
    env: project.env,
    allowFailure: true,
  });
  if (shown.status !== 0) return undefined;
  let parsed: unknown;
  try {
    parsed = parseJsonc(shown.stdout);
  } catch {
    return undefined;
  }
  return previewSetting(parsed, `${devContainerFile} at ${commit.slice(0, 7)}`);
};

export type DispatchOptions = {
  host: RunHost;
  builder?: Agent;
  reviewer?: Agent;
  resolver?: Agent;
  repairs?: number;
  // A commit of the project's repository the run starts from, instead of staging on GitHub.
  base?: string;
  // False ends the run as reviewed where it would publish: no push, no PR.
  publish?: boolean;
};

const tabs = [
  "run",
  "builder",
  "reviewer",
  "resolver",
  "checks",
  "dev",
  "shell",
  "workerd",
] as const;

// The command each tab runs on the execution host. workerd starts the run's own runner.
// CTRL_RUNNER_SERVE, a command that takes the run ID, replaces ctrl run serve: the skill's evals
// start a stub runner with it.
const tabCommand = (
  host: Host,
  tab: (typeof tabs)[number],
  runId: string,
  project: string,
  runtime: Runtime,
  env: NodeJS.ProcessEnv,
) => {
  // Every tab gets the host's runner folder, so none needs a default of its own.
  const dir = `OR_RUNNER_DIR=${quote(host.runnerDir)} `;
  // The cap that admitted the run sizes its sandbox, whatever the host's own environment says.
  // The workerd tab also names the run's project, whose development keys it gives the sandbox.
  const cap = tab === "workerd" ? `OR_MAX_RUNS=${maxRuns(env)} OR_PROJECT=${quote(project)} ` : "";
  if (tab === "workerd" && env.CTRL_RUNNER_SERVE) {
    return `${dir}${cap}${env.CTRL_RUNNER_SERVE} ${quote(runId)}`;
  }
  // On another host, every tab's errors stay in the run's folder there, for the machine that
  // holds the issue's trace to pull. No tab looks up projects or the issues.
  const spans = host.ssh ? "CTRL_SPANS_IN_RUN=1 " : "";
  const [command, ...args] = {
    workerd: ["serve"],
    run: ["follow"],
    builder: ["agent", "builder"],
    reviewer: ["agent", "reviewer"],
    resolver: ["agent", "resolver"],
    checks: ["logs", "checks"],
    dev: ["logs", "dev"],
    shell: ["shell"],
  }[tab];
  // ctrl is the run's runtime's own, which carries everything it needs: no dev shell, no checkout.
  return `${dir}${spans}${cap}${quote(`${runtime.dir}/bin/ctrl`)} run ${command} ${[runId, ...args].map(quote).join(" ")}`;
};

// The folder the run's Herdr workspace opens in on the host: the project's own folder here, and
// the run's folder on another host, which has no checkout of the project or the orchestrator.
const projectFolder = (host: Host, runId: string, project: Project) =>
  host.ssh ? runFolder(host.runnerDir, runId).dir : project.cwd;

// Opens a Herdr workspace for the run on its host, one tab per thing the run does. Its workerd
// tab starts the run's runner.
const openRunWorkspace = (
  host: RunHost,
  runId: string,
  projectName: string,
  label: string,
  workspaceId: unknown,
  runtime: Runtime,
  cwd: string,
  remember: (id: string) => void,
  env: NodeJS.ProcessEnv,
) => {
  const mux = host.mux;
  const existing = mux
    .workspaces()
    .find((workspace) => workspace.id === workspaceId || workspace.label === runId);
  if (existing) {
    remember(existing.id);
    return existing.id;
  }
  const workspace = mux.openWorkspace({ label, cwd, tab: tabs[0] });
  remember(workspace.id);
  mux.run(workspace.tab.paneId, tabCommand(host, tabs[0], runId, projectName, runtime, env));
  for (const tab of tabs.slice(1)) {
    const opened = mux.openTab({ workspace: workspace.id, label: tab, cwd });
    mux.run(opened.paneId, tabCommand(host, tab, runId, projectName, runtime, env));
  }
  return workspace.id;
};

// Makes sure the host's preview gateway runs, for a UI run: when it does not, opens the host's
// `[previews] <host>` workspace with one tab that runs it with the run's runtime. An existing
// workspace is reused, with a new gateway tab: its gateway may have crashed or refused to start.
const ensurePreviewGateway = async (host: RunHost, runtime: Runtime, cwd: string) => {
  if (await host.previewUp()) return;
  const label = `[previews] ${host.name}`;
  const existing = host.mux.workspaces().find((workspace) => workspace.label === label);
  const paneId = existing
    ? host.mux.openTab({ workspace: existing.id, label: "gateway", cwd }).paneId
    : host.mux.openWorkspace({ label, cwd, tab: "gateway" }).tab.paneId;
  const dir = `OR_RUNNER_DIR=${quote(host.runnerDir)} `;
  host.mux.run(paneId, `${dir}${quote(`${runtime.dir}/bin/ctrl`)} preview serve`);
};

// A dispatch the host's cap holds back. `reason` is what an epic lists under waiting.
class CapReached extends Error {
  reason: string;
  constructor(reason: string, message: string) {
    super(message);
    this.reason = reason;
  }
}

// Dispatches an issue, or each ready child of an epic. A child that cannot start yet is listed
// in `waiting` with the reason.
export const dispatch = async (
  projectName: string,
  issueId: string,
  options: DispatchOptions,
  env: NodeJS.ProcessEnv,
) => dispatchWork(resolveProject(projectName, env), issueId, options, env);

const dispatchWork = async (
  project: Project,
  issueId: string,
  options: DispatchOptions,
  env: NodeJS.ProcessEnv,
) => {
  const projectName = project.name;
  gitIdentity(project);
  // Before anything is created: a host that cannot run a runner is refused with what to fix.
  const checks = await checkHost(options.host, macHerdrVersion(env), env);
  if (failures(checks).length > 0) {
    throw new Error(notReady(options.host.name, checks));
  }
  ensureRunStatuses(project);
  const [issue] = JSON.parse(bd(project, ["show", issueId, "--json"])) as Issue[];
  if (issue.issue_type !== "epic") return await dispatchIssue(project, issue, options, env);
  const children = (
    JSON.parse(bd(project, ["list", "--parent", issueId, "--all", "--json"])) as Issue[]
  ).filter((child) => child.status === "open");
  const runs = [];
  const waiting = [];
  let held = false;
  for (const listed of children) {
    // bd list leaves out dependencies, which the approval fingerprint covers. A child that
    // cannot be looked up ends the dispatch with the epic's error.
    const [child] = JSON.parse(bd(project, ["show", listed.id, "--json"])) as Issue[];
    try {
      runs.push(await dispatchIssue(project, child, options, env, true));
    } catch (error) {
      held ||= error instanceof CapReached;
      const reason = error instanceof CapReached ? error.reason : (error as Error).message;
      waiting.push({ issue: child.id, title: child.title, reason });
    }
  }
  // A child the cap held back is waiting, not failed: the epic reports them all.
  if (runs.length === 0 && !held) {
    const reasons = waiting.map((entry) => entry.reason).join(" ");
    throw new Error(
      `No child of the epic ${issueId} can start. ${reasons || "It has no open children."}`,
    );
  }
  return { project: projectName, epic: issueId, runs, waiting };
};

const dispatchIssue = (
  project: Project,
  issue: Issue,
  options: DispatchOptions,
  env: NodeJS.ProcessEnv,
  // A child of an epic that cannot start waits and the epic goes on: its span is its own.
  child = false,
) =>
  traced(
    env,
    { project: project.name, issue: issue.id, name: "dispatch", own: child },
    (attributes) => {
      // A refused repeat dispatch still names the run the issue has.
      if (typeof issue.metadata?.run_id === "string")
        attributes["or.run.id"] = issue.metadata.run_id;
      return dispatchIssueOf(
        project,
        issue,
        options,
        env,
        (runId) => {
          attributes["or.run.id"] = runId;
        },
        (held) => Object.assign(attributes, held),
      );
    },
  );

const dispatchIssueOf = async (
  project: Project,
  issue: Issue,
  options: DispatchOptions,
  env: NodeJS.ProcessEnv,
  noteRun: (runId: string) => void,
  holdBack: (attributes: Attributes) => void,
) => {
  const projectName = project.name;
  const issueId = issue.id;
  if (issue.status !== "open") throw new Error(`${issueId} is ${issue.status}, not open.`);
  const approval = approvalStatus(issue);
  if (approval !== "approved") {
    throw new Error(
      approval === "stale"
        ? `${issueId} changed since it was approved. Run ctrl approve ${projectName} ${issueId}.`
        : `${issueId} is not approved. Run ctrl approve ${projectName} ${issueId}.`,
    );
  }
  const ready = JSON.parse(
    bd(project, ["ready", "--label", "approved", "--limit", "0", "--json"]),
  ) as Issue[];
  if (!ready.some((candidate) => candidate.id === issueId)) {
    const blockers = (issue.dependencies ?? [])
      .filter((dependency) => dependency.dependency_type === "blocks")
      .map((dependency) => dependency.id);
    throw new Error(
      `${issueId} is not ready${blockers.length ? `; it is blocked by ${blockers.join(", ")}` : ""}.`,
    );
  }
  // The host keeps at most OR_MAX_RUNS runs active; nothing queues or waits for a place. They are
  // the runs the host itself holds, whichever machine dispatched them, other than the run this
  // dispatch continues: its folder, left by a failed start, is not a second run. An earlier run of
  // a changed issue keeps its place until ctrl close.
  const cap = maxRuns(env);
  const continued = runIdFor(projectName, issueId, fingerprint(issue));
  const active = (await options.host.activeRuns()).filter((id) => id !== continued);
  if (active.length >= cap) {
    const reason = `the host is running ${active.length} run${active.length === 1 ? "" : "s"} (OR_MAX_RUNS)`;
    holdBack({ "or.dispatch.held_back": reason, "or.max_runs": cap });
    throw new CapReached(
      reason,
      `${issueId} was not dispatched: ${reason}: ${active.join(", ")}. Close one with ctrl close, or raise OR_MAX_RUNS.`,
    );
  }
  // A child's epic goes with it: its brief holds the decisions the epic's issues share. Its text
  // reaches the builder, so it must be approved as it is.
  let epic: Submission["epic"];
  if (issue.parent) {
    const [parent] = JSON.parse(bd(project, ["show", issue.parent, "--json"])) as Issue[];
    if (parent.issue_type === "epic") {
      if (approvalStatus(parent) !== "approved") {
        throw new Error(
          `${issueId}'s epic ${parent.id} changed since it was approved. Run ctrl approve ${projectName} ${parent.id}.`,
        );
      }
      epic = {
        issue: parent.id,
        title: parent.title,
        description: parent.description ?? "",
        acceptance: parent.acceptance_criteria ?? "",
      };
    }
  }
  const identity = gitIdentity(project);
  const baseBranch = stagingBranch;
  const { repo, baseCommit, pack } =
    options.base === undefined
      ? githubBase(project, baseBranch, env)
      : localBase(project, options.base);
  // A project without a package.json yet, like a new one, starts without an install.
  const hasPackage =
    run("git", ["cat-file", "-e", `${baseCommit}:package.json`], {
      cwd: project.cwd,
      env: project.env,
      allowFailure: true,
    }).status === 0;
  const ui = (issue.labels ?? []).includes("ui");
  const preview = previewAt(project, baseCommit);

  const submission: Submission = {
    runId: runIdFor(projectName, issueId, fingerprint(issue)),
    // The dispatch spans already in the trace, and this one.
    runNumber:
      (readTrace(env, projectName, issueId)?.spans.filter((span) => span.name === "dispatch")
        .length ?? 0) + 1,
    project: projectName,
    issue: issueId,
    title: issue.title,
    issueType: issue.issue_type,
    description: issue.description ?? "",
    acceptance: issue.acceptance_criteria ?? "",
    ...(epic ? { epic } : {}),
    ui,
    repo,
    baseBranch,
    baseCommit,
    install: hasPackage ? commands.install : undefined,
    check: commands.check,
    dev: ui ? commands.dev : undefined,
    ...(preview ? { preview } : {}),
    git: identity,
    builder: options.builder ?? "claude",
    reviewer: options.reviewer ?? "codex",
    resolver: options.resolver ?? "claude",
    repairs: options.repairs ?? defaultRepairs,
    ...(options.publish === false ? { publish: false } : {}),
    pack: pack.toString("base64"),
  };
  // Before anything is submitted or any tab opens: one call to the run's Durable Object takes the
  // whole submission, so a base whose snapshot is still too large cannot run.
  const size = Buffer.byteLength(JSON.stringify(submission));
  if (size > submissionLimit) {
    throw new Error(
      `${projectName}'s base snapshot at ${baseCommit.slice(0, 7)} is too large to run: the submission is ${mib(size)} MiB, and the runner accepts at most ${mib(submissionLimit)} MiB.`,
    );
  }
  const runId = submission.runId;
  noteRun(runId);
  const workspaceId =
    issue.metadata?.run_id === runId && issue.metadata?.run_host === options.host.name
      ? issue.metadata?.run_workspace
      : undefined;
  // The runtime this run's tabs use, built and linked from the run's folder before any tab
  // opens, on the host that runs it. The Mac picks the commit and the nixpkgs revision the host's
  // preparation needs.
  const runtime = await options.host.prepareRuntime(
    runId,
    pickRuntime(orchestratorRoot(env), env, runnerToken(env)),
  );
  // The workerd tab builds the project's dev container from the base commit, before the runner
  // starts and gets the job.
  options.host.saveBase(runId, baseCommit, pack);
  // Recorded first, so `ctrl close --keep-open` can clean up a runner that fails to start.
  bd(project, [
    "update",
    issueId,
    "--status",
    "building",
    `--set-metadata=run_id=${runId}`,
    `--set-metadata=run_host=${options.host.name}`,
    ...(workspaceId ? [] : ["--unset-metadata=run_workspace"]),
  ]);
  if (ui)
    await ensurePreviewGateway(options.host, runtime, projectFolder(options.host, runId, project));
  const title = issue.title.replace(/\s+/g, " ").trim();
  const shortTitle = title.length > 60 ? `${title.slice(0, 59).trimEnd()}…` : title;
  const workspace = openRunWorkspace(
    options.host,
    runId,
    projectName,
    `[${issueId}] ${shortTitle}`,
    workspaceId,
    runtime,
    projectFolder(options.host, runId, project),
    (id) => bd(project, ["update", issueId, `--set-metadata=run_workspace=${id}`]),
    env,
  );
  const keepOpen = `ctrl close ${projectName} ${issueId} --keep-open`;
  // Its workerd tab builds the sandbox image first, which takes minutes when the image's tools
  // have new releases.
  const seconds = Number(env.CTRL_RUNNER_WAIT ?? 900);
  // A tab that fails to start the runner writes why, and dispatch stops waiting for it.
  let up = false;
  for (let waited = 0; !up && waited < seconds; waited += 2) {
    up = await options.host.waitForRunner(runId, Math.min(2, seconds - waited));
    const failure = up ? undefined : await options.host.startFailure(runId);
    if (failure) {
      // The run, workspace, and runtime stay: dispatching again, once the tab has retried,
      // finds them.
      bd(project, ["update", issueId, "--status", "open"]);
      throw new Error(
        `${failure}\nFix it, then press Enter in the run's workerd tab, and dispatch again.`,
      );
    }
  }
  if (!up) {
    throw new Error(
      `The runner of ${runId} on ${options.host.name} did not start within ${seconds} s. See the workerd tab of its workspace. Then ${keepOpen} and dispatch again.`,
    );
  }
  // A runner that already holds this run, after the issue was reopened by hand, keeps it.
  const submitted = await options.host.call(runId, "POST", "/runs", submission);
  if (submitted.status !== 201 && submitted.status !== 409) {
    throw new Error(
      `The runner refused the job (${submitted.status}): ${String(submitted.body.error)}. ${keepOpen} before dispatching again.`,
    );
  }
  return {
    project: projectName,
    issue: issueId,
    runId,
    host: options.host.name,
    new: submitted.status === 201,
    workspace,
  };
};

export const defaultRepairs = 3;

export const parseRepairs = (value: string | undefined): number | undefined => {
  if (value === undefined) return undefined;
  if (!/^\d+$/.test(value) || Number(value) > 10) {
    throw new Error("--repairs must be a whole number from 0 to 10.");
  }
  return Number(value);
};

export const parseAgent = (value: string | undefined, flag: string): Agent | undefined => {
  if (value === undefined) return undefined;
  if (!agents.includes(value as Agent))
    throw new Error(`${flag} must be one of ${agents.join(", ")}.`);
  return value as Agent;
};
