// The test-selection eval's agent round: every trial in tasks.json dispatched at once, as real runs
// with --no-publish from one base commit, in a throwaway project; then each run's transcripts and
// spans graded. Nothing is pushed, no PR opens, and nothing reaches the projects' own stores. Run
// by hand on the Mac, from the checkout in the dev shell:
//
//   node evals/test-selection/round.ts <base commit> <label> [--only <trial index>…]
//
// Results go to results/<label>/round/. Each trial ends when its run is reviewed or ended, waits
// at a gate, or reaches the 30-minute cap; then it is closed and its final change kept.
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { isEnded, type RunView } from "@orchestrator/run-protocol";
import { resolveHost } from "../../src/host.ts";
import { dispatchCount, runLogsDir } from "../../src/run-logs.ts";
import { issueTelemetryDir, readTrace } from "../../src/telemetry.ts";
import { claudeCommands, codexCommands, testCommands, type ClassedCommand } from "./grade.ts";

const here = dirname(fileURLToPath(import.meta.url));
const checkout = join(here, "../..");
const project = "orchestrator-eval";
const evalRoot = join(homedir(), ".local/state/orchestrator/evals");
const capMs = 30 * 60_000;
const pollMs = 20_000;

type Task = {
  why: string;
  title: string;
  goal: string;
  scope: string;
  acceptanceCriteria: string[];
};
type Trial = { task: string; builder: string; reviewer: string; host: string };

// The eval's commands find only the eval project, and each host keeps up to four runs.
const env: NodeJS.ProcessEnv = { ...process.env, OR_PROJECT_ROOTS: evalRoot, OR_MAX_RUNS: "4" };

const sh = (command: string, args: string[], options: { cwd?: string; input?: string } = {}) => {
  const result = spawnSync(command, args, {
    ...options,
    env,
    encoding: "utf8",
    maxBuffer: 1 << 28,
  });
  if (result.status !== 0) {
    throw new Error(`${command} ${args.join(" ")} failed: ${result.stderr || result.stdout}`);
  }
  return result.stdout.trim();
};
const ctrl = (args: string[], input?: string) => sh("ctrl", args, { input });
const lastJson = <T>(text: string) => JSON.parse(text.trim().split("\n").at(-1) ?? "{}") as T;

// A clone of this checkout at the base, as a project with its own Beads store (prefix EV) and no
// remote of any kind. Its origin names the orchestrator's GitHub repository, which dispatch
// reads the repository's name from; nothing fetches or pushes there.
const createProject = (base: string) => {
  const folder = join(evalRoot, project);
  rmSync(folder, { recursive: true, force: true });
  // The eval project's telemetry from earlier rounds.
  rmSync(dirname(issueTelemetryDir(env, project, "EV-1")), { recursive: true, force: true });
  mkdirSync(evalRoot, { recursive: true });
  sh("git", ["clone", "-q", "--no-hardlinks", checkout, folder]);
  const git = (args: string[]) => sh("git", ["-C", folder, ...args]);
  git(["switch", "-q", "-c", "eval", base]);
  if (existsSync(join(folder, ".beads"))) {
    git(["rm", "-rq", ".beads"]);
    git([
      "-c",
      "user.name=eval",
      "-c",
      "user.email=eval@localhost",
      "commit",
      "-qm",
      "eval: no Beads store",
    ]);
  }
  // ctrl stops at the Dolt remote bd init copies from the clone's origin, after creating the store.
  spawnSync("ctrl", ["projects", "add", folder, "--prefix", "EV"], { env, encoding: "utf8" });
  spawnSync("bd", ["dolt", "remote", "remove", "origin"], { cwd: folder, env, encoding: "utf8" });
  if (sh("bd", ["dolt", "remote", "list", "--json"], { cwd: folder }).replace(/\s/g, "") !== "[]") {
    throw new Error(`The eval project's Beads store still has a Dolt remote.`);
  }
  const origin = sh("git", ["-C", checkout, "remote", "get-url", "origin"]).replace(
    /^git@github\.com:/,
    "https://github.com/",
  );
  git(["remote", "set-url", "origin", origin]);
  return folder;
};

const dispatch = (issue: string, trial: Trial, base: string) =>
  new Promise<string>((resolve) => {
    const args = ["dispatch", project, issue, "--host", trial.host, "--builder", trial.builder];
    args.push("--reviewer", trial.reviewer, "--no-publish", "--base", base);
    const child = spawn("ctrl", args, { env, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    child.stdout.on("data", (chunk) => (out += chunk));
    child.stderr.on("data", (chunk) => (out += chunk));
    child.on("close", () => resolve(out));
  });

const view = async (host: string, runId: string) => {
  try {
    const answer = await resolveHost(host, env).call(runId, "GET", `/runs/${runId}`);
    return answer.status === 200 ? (answer.body as unknown as RunView) : undefined;
  } catch {
    return undefined;
  }
};

// The trial's change from the base, from the sandbox before closing removes it; "" when the
// host cannot be reached, so one trial's failure does not end the round.
const finalChange = (host: string, container: string, base: string) => {
  try {
    const result = resolveHost(host, env).shell(
      `docker exec ${container} git -c safe.directory='*' -C /workspace/repo diff --binary ${base} HEAD`,
    );
    return result.status === 0 ? result.stdout : "";
  } catch (error) {
    console.error(`The change from ${container} on ${host}: ${(error as Error).message}`);
    return "";
  }
};

// The session logs of a turn the cap stopped, which or-agent copies out only when a turn ends:
// each agent CLI's newest log in the sandbox, saved where the run's other sessions go, as
// unfinished.<agent>.jsonl, before closing removes the sandbox.
const unfinishedSessions = (host: string, container: string, dir: string) => {
  const homes = "/root /home/*";
  const logs = {
    claude: `for h in ${homes}; do ls $h/.claude/projects/*/*.jsonl; done 2>/dev/null`,
    codex: `for h in ${homes}; do ls $h/.codex/sessions/*/*/*/rollout-*.jsonl; done 2>/dev/null`,
  };
  for (const [agent, newest] of Object.entries(logs)) {
    try {
      const result = resolveHost(host, env).shell(
        `docker exec ${container} sh -c 'f=$(ls -t $(${newest}) 2>/dev/null | head -n 1); [ -n "$f" ] && cat "$f"'`,
      );
      if (result.status === 0 && result.stdout.trim()) {
        mkdirSync(join(dir, "sessions"), { recursive: true });
        writeFileSync(join(dir, "sessions", `unfinished.${agent}.jsonl`), result.stdout);
      }
    } catch (error) {
      console.error(`The ${agent} session from ${container}: ${(error as Error).message}`);
    }
  }
};

const files = (patch: string) =>
  [...patch.matchAll(/^diff --git a\/(\S+) b\//gm)].map((match) => match[1]);

// Each agent session of the run, by role, as the commands it ran that test something.
const sessionTests = (dir: string) => {
  const sessions = join(dir, "sessions");
  const byRole: Record<string, (ClassedCommand & { session: string })[]> = {
    builder: [],
    reviewer: [],
  };
  if (!existsSync(sessions)) return byRole;
  for (const file of readdirSync(sessions).sort()) {
    const text = readFileSync(join(sessions, file), "utf8");
    const commands = file.endsWith(".claude.jsonl") ? claudeCommands(text) : codexCommands(text);
    const role = file.startsWith("review") ? "reviewer" : "builder";
    byRole[role].push(...testCommands(commands).map((command) => ({ ...command, session: file })));
  }
  return byRole;
};

type Run = {
  issue: string;
  trial: Trial;
  runId?: string;
  end: string;
  startedMs: number;
  endedMs?: number;
};

// `unfinished` holds the session logs of a turn the cap stopped, if any.
const grade = (
  { issue, trial, end, startedMs, endedMs }: Run,
  patch: string,
  unfinished?: string,
) => {
  const n = dispatchCount(env, project, issue);
  const tests = sessionTests(runLogsDir(env, project, issue, n));
  if (unfinished) {
    const more = sessionTests(unfinished);
    tests.builder.push(...more.builder);
    tests.reviewer.push(...more.reviewer);
  }
  const spans = (readTrace(env, project, issue)?.spans ?? []).filter(
    (span) => span.startMs >= startedMs,
  );
  const seconds = (operation: string) =>
    spans
      .filter((span) => span.attributes["or.operation"] === operation)
      .map((span) => Math.round((span.endMs - span.startMs) / 1000));
  const all = [...tests.builder, ...tests.reviewer];
  const fullRuns = all.filter((command) => command.tests === "full").length;
  return {
    issue,
    ...trial,
    end,
    startedMs,
    endedMs,
    minutes: Math.round(((endedMs ?? Date.now()) - startedMs) / 6000) / 10,
    builderTurns: seconds("build").length,
    repairs: Math.max(0, seconds("build").length - 1),
    checkSteps: seconds("check"),
    reviews: seconds("review").length,
    testCommands: Object.fromEntries(
      Object.entries(tests).map(([role, commands]) => [
        role,
        commands.map(({ tests: kind, seconds: took, text, session }) => ({
          tests: kind,
          seconds: took,
          session,
          command: text.length > 300 ? `${text.slice(0, 300)}…` : text,
        })),
      ]),
    ),
    testSeconds: Math.round(all.reduce((sum, command) => sum + (command.seconds ?? 0), 0)),
    fullRuns,
    changedFiles: files(patch),
    // Graded by correct.ts once the round is over: the change passes the whole check.
    noFullRun: fullRuns === 0,
  };
};

// A finished round graded again from its runs' saved transcripts and spans, after a grader fix.
const regrade = (label: string) => {
  const file = join(here, "results", label, "round", "results.json");
  const round = JSON.parse(readFileSync(file, "utf8")) as { results: Record<string, unknown>[] };
  round.results = round.results.map((result) => {
    if (result.end === "not dispatched") return result;
    const run = {
      ...(result as unknown as Run),
      trial: result as unknown as Trial,
      startedMs: Number(result.startedMs ?? 0),
    };
    const patch = readFileSync(join(dirname(file), `${result.issue}.patch`), "utf8");
    return { ...result, ...grade(run, patch), minutes: result.minutes };
  });
  writeFileSync(file, `${JSON.stringify(round, null, 2)}\n`);
  return round.results;
};

const report = (results: Record<string, unknown>[]) => {
  for (const r of results) {
    console.log(
      `${r.issue} ${r.task} ${r.builder}/${r.reviewer}@${r.host}: ${r.end}, ${r.minutes ?? "-"} min, turns ${r.builderTurns ?? "-"}, checks ${JSON.stringify(r.checkSteps ?? [])} s, test time ${r.testSeconds ?? "-"} s, full runs ${r.fullRuns ?? "-"}`,
    );
  }
};

const main = async () => {
  const args = process.argv.slice(2);
  if (args[0] === "--regrade" && args[1]) {
    report(regrade(args[1]));
    return;
  }
  const [base, label] = args;
  const only = args.includes("--only") ? args.slice(args.indexOf("--only") + 1).map(Number) : [];
  if (!base || !label) {
    console.error(
      "Usage: node evals/test-selection/round.ts <base commit> <label> [--only <trial index>…]",
    );
    process.exit(2);
  }
  const { tasks, trials } = JSON.parse(readFileSync(join(here, "tasks.json"), "utf8")) as {
    tasks: Record<string, Task>;
    trials: Trial[];
  };
  const chosen = trials
    .map((trial, index) => ({ trial, index }))
    .filter(({ index }) => only.length === 0 || only.includes(index));
  const fullBase = sh("git", ["-C", checkout, "rev-parse", base]);
  const out = join(here, "results", label, "round");
  rmSync(out, { recursive: true, force: true });
  mkdirSync(out, { recursive: true });
  // The Mac stays awake until the round ends: asleep, it neither polls nor closes the runs.
  if (process.platform === "darwin") {
    spawn("caffeinate", ["-i", "-w", String(process.pid)], { stdio: "ignore" }).unref();
  }
  const folder = createProject(fullBase);
  console.log(`Eval project ${folder} at ${fullBase.slice(0, 7)}`);

  // One issue per trial, with its task's brief, approved as the person would.
  const issues = chosen.map(({ trial }) => {
    const { why: _why, ...task } = tasks[trial.task];
    const brief = { project, type: "feature", ...task };
    const { id } = lastJson<{ id: string }>(ctrl(["draft", "-"], JSON.stringify(brief)));
    ctrl(["approve", project, id, "--yes"]);
    return id;
  });

  // One dispatch at a time, since they share the project's Beads store; each run's time and cap
  // count from its own dispatch.
  const runs: Run[] = [];
  for (const [i, { trial }] of chosen.entries()) {
    const startedMs = Date.now();
    const output = await dispatch(issues[i], trial, fullBase);
    const runId = (/"runId":"([^"]+)"/.exec(output) ?? [])[1];
    const what = runId ?? `not dispatched: ${output.trim().split("\n").at(-1)}`;
    console.log(
      `${issues[i]} ${trial.task} ${trial.builder}/${trial.reviewer} on ${trial.host}: ${what}`,
    );
    runs.push({ issue: issues[i], trial, runId, end: runId ? "" : "not dispatched", startedMs });
  }

  // Each trial's result, written as it ends, so a round that stops early keeps what it graded.
  const results = new Map<string, object>(
    runs.map((run) => [run.issue, { issue: run.issue, ...run.trial, end: run.end || "running" }]),
  );
  const save = () =>
    writeFileSync(
      join(out, "results.json"),
      `${JSON.stringify({ base: fullBase, results: [...results.values()] }, null, 2)}\n`,
    );
  save();

  // Wait for every run to be done, stopped at a gate, or past the cap.
  const pending = new Set(runs.filter((run) => run.runId));
  while (pending.size) {
    for (const run of pending) {
      const current = await view(run.trial.host, run.runId!);
      const status = current?.status;
      const timedOut = Date.now() - run.startedMs > capMs;
      const done = status && (isEnded(status) || current?.prompt !== null);
      if (!done && !timedOut) continue;
      run.end =
        timedOut && !done ? "timed out" : status === "reviewed" ? "reviewed" : `stopped: ${status}`;
      const patch = current?.container
        ? finalChange(run.trial.host, current.container, fullBase)
        : "";
      const unfinished = join(out, `${run.issue}.unfinished`);
      if (current?.container && !done)
        unfinishedSessions(run.trial.host, current.container, unfinished);
      // A reviewed run closes as done; any other is stopped, keeping its logs the same way.
      const close = [
        "close",
        project,
        run.issue,
        ...(status === "reviewed" ? [] : ["--keep-open"]),
      ];
      spawnSync("ctrl", close, { env, encoding: "utf8" });
      run.endedMs = Date.now();
      pending.delete(run);
      const took = Math.round((run.endedMs - run.startedMs) / 60_000);
      console.log(`${run.issue}: ${run.end} after ${took} min`);
      writeFileSync(join(out, `${run.issue}.patch`), patch);
      results.set(run.issue, grade(run, patch, unfinished));
      save();
    }
    if (pending.size) await sleep(pollMs);
  }

  report([...results.values()] as Record<string, unknown>[]);
  rmSync(folder, { recursive: true, force: true });
};

await main();
