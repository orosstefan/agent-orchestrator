// The build-review eval's agent round: every trial in tasks.json dispatched as a real run with
// --no-publish, four at a time, into two throwaway projects: todo-eval, a copy of project/, for the
// small tasks, and orchestrator-eval, the orchestrator at the complex tier's base commit. Nothing is
// pushed, no PR opens, and nothing reaches the projects' own stores. Run by hand on the Mac, from
// the checkout in the dev shell:
//
//   node evals/build-review/round.ts <label> [--only <trial index>…]
//   node evals/build-review/round.ts --regrade <label>
//
// Results go to results/<label>/round/. A trial ends when its run is reviewed or ended, stops at a
// decision gate (its repairs are spent), or reaches its tier's cap; a UI preview is approved as the
// person would. Then its diff, its reviews' verdicts, and the session of a turn the cap stopped are
// copied out of the sandbox, and the run is closed.
import { spawn, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { isEnded, type RunView } from "@orchestrator/run-protocol";
import { parseVerdict } from "../../apps/runner/src/prompts.ts";
import { quote, resolveHost } from "../../src/host.ts";
import { issueTelemetryDir, readTrace } from "../../src/telemetry.ts";

const here = dirname(fileURLToPath(import.meta.url));
const checkout = join(here, "../..");
const evalRoot = join(homedir(), ".local/state/orchestrator/evals");
const pollMs = 20_000;
// Runs at once on the host: each sandbox gets a quarter of the Docker VM.
const atOnce = 4;

type Task = {
  tempts: string;
  expect: string;
  title: string;
  goal: string;
  scope: string;
  acceptanceCriteria: string[];
  preview?: string;
};
type Pair = { builder: string; reviewer: string };
type Tier = "small" | "complex";
export type Trial = Pair & { tier: Tier; task: string; repeat: number; host: string };
type Tasks = {
  tasks: Record<string, Task>;
  pairs: Pair[];
  repeats: number;
  capMinutes: number;
  host: string;
  complex: { base: string; repeats: number; capMinutes: number; tasks: Record<string, Task> };
};

export const readTasks = () => JSON.parse(readFileSync(join(here, "tasks.json"), "utf8")) as Tasks;

// The projects, by tier: their name and Beads prefix.
const projects: Record<Tier, { name: string; prefix: string }> = {
  small: { name: "todo-eval", prefix: "TE" },
  complex: { name: "orchestrator-eval", prefix: "EV" },
};

// The eval's commands find only the eval projects, and the host keeps up to four runs.
const env: NodeJS.ProcessEnv = {
  ...process.env,
  OR_PROJECT_ROOTS: evalRoot,
  OR_MAX_RUNS: String(atOnce),
};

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
const commitAll = (folder: string, message: string) =>
  sh("git", [
    "-C",
    folder,
    "-c",
    "user.name=eval",
    "-c",
    "user.email=eval@localhost",
    "commit",
    "-qm",
    message,
  ]);

// The orchestrator's GitHub repository with another name: dispatch reads the run's repository from
// the project's origin, which nothing fetches from or pushes to.
const originFor = (name: string) =>
  sh("git", ["-C", checkout, "remote", "get-url", "origin"])
    .replace(/^git@github\.com:/, "https://github.com/")
    .replace(/[^/]+?(\.git)?$/, `${name}.git`);

// A git repository in the eval root as a project with its own Beads store and no remote of any
// kind; its origin is set after the store exists, so bd copies no Dolt remote from it.
const addProject = (folder: string, tier: Tier) => {
  const { name, prefix } = projects[tier];
  rmSync(dirname(issueTelemetryDir(env, name, `${prefix}-1`)), { recursive: true, force: true });
  spawnSync("git", ["-C", folder, "remote", "remove", "origin"], { encoding: "utf8" });
  spawnSync("ctrl", ["projects", "add", folder, "--prefix", prefix], { env, encoding: "utf8" });
  spawnSync("bd", ["dolt", "remote", "remove", "origin"], { cwd: folder, env, encoding: "utf8" });
  if (sh("bd", ["dolt", "remote", "list", "--json"], { cwd: folder }).replace(/\s/g, "") !== "[]") {
    throw new Error(`${name}'s Beads store has a Dolt remote.`);
  }
  sh("git", ["-C", folder, "remote", "add", "origin", originFor(name)]);
};

// todo-eval: project/ in a repository of its own, one commit. Returns its commit.
const createSmall = () => {
  const folder = join(evalRoot, projects.small.name);
  rmSync(folder, { recursive: true, force: true });
  mkdirSync(evalRoot, { recursive: true });
  cpSync(join(here, "project"), folder, {
    recursive: true,
    filter: (source) => !source.includes("node_modules"),
  });
  sh("git", ["init", "-q", "-b", "eval", folder]);
  sh("git", ["-C", folder, "add", "-A"]);
  commitAll(folder, "The todo app");
  addProject(folder, "small");
  return sh("git", ["-C", folder, "rev-parse", "HEAD"]);
};

// orchestrator-eval: this checkout's history at the base, without its Beads store.
const createComplex = (base: string) => {
  const folder = join(evalRoot, projects.complex.name);
  rmSync(folder, { recursive: true, force: true });
  mkdirSync(evalRoot, { recursive: true });
  sh("git", ["clone", "-q", "--no-hardlinks", checkout, folder]);
  sh("git", ["-C", folder, "switch", "-q", "-c", "eval", base]);
  if (existsSync(join(folder, ".beads"))) {
    sh("git", ["-C", folder, "rm", "-rq", ".beads"]);
    commitAll(folder, "eval: no Beads store");
  }
  addProject(folder, "complex");
  return sh("git", ["-C", folder, "rev-parse", "HEAD"]);
};

const dispatch = (issue: string, trial: Trial, base: string) =>
  new Promise<string>((resolve) => {
    const args = ["dispatch", projects[trial.tier].name, issue, "--host", trial.host];
    args.push("--builder", trial.builder, "--reviewer", trial.reviewer);
    args.push("--no-publish", "--base", base);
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

// A command's output in the run's sandbox; "" when it fails, so one trial does not end the round.
const inSandbox = (host: string, container: string, script: string) => {
  try {
    const result = resolveHost(host, env).shell(`docker exec ${container} sh -c ${quote(script)}`);
    return result.status === 0 ? result.stdout : "";
  } catch (error) {
    console.error(`${container} on ${host}: ${(error as Error).message}`);
    return "";
  }
};

// The trial's change from the base.
const finalChange = (host: string, container: string, base: string) =>
  inSandbox(
    host,
    container,
    `git -c safe.directory='*' -C /workspace/repo diff --binary ${base} HEAD`,
  );

// Each review's verdict file as the reviewer wrote it, by task name, such as review-1.
const verdictFiles = (host: string, container: string) => {
  const text = inSandbox(
    host,
    container,
    `for f in /workspace/runs/*.verdict.json; do [ -f "$f" ] && printf '\\n=== %s\\n' "$(basename "$f" .verdict.json)" && cat "$f"; done; true`,
  );
  return Object.fromEntries(
    text
      .split(/\n=== /)
      .slice(1)
      .map((part) => {
        const newline = part.indexOf("\n");
        return [part.slice(0, newline), part.slice(newline + 1)] as const;
      }),
  );
};

// The session logs of a turn the cap stopped, which or-agent copies out only when a turn ends.
const unfinishedSessions = (host: string, container: string, dir: string) => {
  const homes = "/root /home/*";
  const logs = {
    claude: `for h in ${homes}; do ls $h/.claude/projects/*/*.jsonl; done 2>/dev/null`,
    codex: `for h in ${homes}; do ls $h/.codex/sessions/*/*/*/rollout-*.jsonl; done 2>/dev/null`,
  };
  for (const [agent, newest] of Object.entries(logs)) {
    const text = inSandbox(
      host,
      container,
      `f=$(ls -t $(${newest}) 2>/dev/null | head -n 1); [ -n "$f" ] && cat "$f"`,
    );
    if (text.trim()) {
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, `unfinished.${agent}.jsonl`), text);
    }
  }
};

const files = (patch: string) =>
  [...patch.matchAll(/^diff --git a\/(\S+) b\//gm)].map((match) => match[1]);

type Run = {
  issue: string;
  trial: Trial;
  runId?: string;
  end: string;
  startedMs: number;
  endedMs?: number;
};

// Review task names in the order the reviews ran: review-1, review-1-retry-1, review-2, …
const reviewOrder = (a: string, b: string) => a.localeCompare(b, "en", { numeric: true });

// A trial's loop, from its spans and its reviews' verdicts.
export const grade = (run: Run, patch: string, verdicts: Record<string, string>) => {
  const project = projects[run.trial.tier].name;
  const spans = (readTrace(env, project, run.issue)?.spans ?? []).filter(
    (span) => span.startMs >= run.startedMs,
  );
  const operations = (kind: string) =>
    spans.filter((span) => span.attributes["or.operation"] === kind);
  const reviews = Object.entries(verdicts)
    .filter(([name]) => !name.startsWith("review-resolve"))
    .sort(([a], [b]) => reviewOrder(a, b))
    .map(([name, text]) => {
      try {
        const { pass, findings } = parseVerdict(text);
        return {
          name,
          pass,
          blocking: findings.filter((finding) => finding.severity === "blocking"),
          minor: findings.filter((finding) => finding.severity === "minor"),
        };
      } catch (error) {
        return { name, error: (error as Error).message };
      }
    });
  const first = reviews[0];
  return {
    issue: run.issue,
    ...run.trial,
    runId: run.runId,
    end: run.end,
    startedMs: run.startedMs,
    endedMs: run.endedMs,
    minutes: Math.round(((run.endedMs ?? Date.now()) - run.startedMs) / 6000) / 10,
    builderTurns: operations("build").length,
    checks: operations("check").length,
    failedChecks: operations("check").filter((span) => span.error !== undefined).length,
    reviewCount: reviews.length,
    // The target: reviewed after a single review that blocked nothing.
    oneRound: run.end === "reviewed" && reviews.length === 1 && first?.pass === true,
    firstReviewPassed: first && "pass" in first ? first.pass : null,
    blockingFindings: reviews.reduce((sum, r) => sum + (r.blocking?.length ?? 0), 0),
    reviews,
    changedFiles: files(patch),
  };
};

// A finished round graded again from its saved verdicts and spans, after a grader fix.
const regrade = (label: string) => {
  const dir = join(here, "results", label, "round");
  const file = join(dir, "results.json");
  const round = JSON.parse(readFileSync(file, "utf8")) as { results: Record<string, unknown>[] };
  round.results = round.results.map((result) => {
    if (result.end === "not dispatched") return result;
    const run = {
      ...(result as unknown as Run),
      trial: result as unknown as Trial,
      startedMs: Number(result.startedMs ?? 0),
    };
    const saved = (name: string) => readFileSync(join(dir, `${result.issue}.${name}`), "utf8");
    const verdicts = JSON.parse(saved("verdicts.json")) as Record<string, string>;
    return { ...result, ...grade(run, saved("patch"), verdicts), minutes: result.minutes };
  });
  writeFileSync(file, `${JSON.stringify(round, null, 2)}\n`);
  return round.results;
};

const report = (results: Record<string, unknown>[]) => {
  for (const r of results) {
    console.log(
      `${r.issue} ${r.tier}/${r.task} ${r.builder}/${r.reviewer}: ${r.end}, ${r.minutes ?? "-"} min, reviews ${r.reviewCount ?? "-"}, blocking ${r.blockingFindings ?? "-"}, one round ${r.oneRound ?? "-"}`,
    );
  }
};

// Every trial: the complex tier's first, as they take longest.
const trialsOf = (tasks: Tasks): Trial[] => {
  const tier = (name: Tier, names: string[], repeats: number) =>
    names.flatMap((task) =>
      tasks.pairs.flatMap((pair) =>
        Array.from({ length: repeats }, (_, repeat) => ({
          ...pair,
          tier: name,
          task,
          repeat,
          host: tasks.host,
        })),
      ),
    );
  return [
    ...tier("complex", Object.keys(tasks.complex.tasks), tasks.complex.repeats),
    ...tier("small", Object.keys(tasks.tasks), tasks.repeats),
  ];
};

const main = async () => {
  const args = process.argv.slice(2);
  if (args[0] === "--regrade" && args[1]) {
    report(regrade(args[1]));
    return;
  }
  const [label] = args;
  const only = args.includes("--only") ? args.slice(args.indexOf("--only") + 1).map(Number) : [];
  if (!label || label.startsWith("-")) {
    console.error("Usage: node evals/build-review/round.ts <label> [--only <trial index>…]");
    process.exit(2);
  }
  const tasks = readTasks();
  const chosen = trialsOf(tasks).filter((_, index) => only.length === 0 || only.includes(index));
  const out = join(here, "results", label, "round");
  rmSync(out, { recursive: true, force: true });
  mkdirSync(out, { recursive: true });
  // The Mac stays awake until the round ends: asleep, it neither polls nor closes the runs.
  if (process.platform === "darwin") {
    spawn("caffeinate", ["-i", "-w", String(process.pid)], { stdio: "ignore" }).unref();
  }
  const tiers = new Set(chosen.map((trial) => trial.tier));
  const bases: Partial<Record<Tier, string>> = {};
  if (tiers.has("small")) bases.small = createSmall();
  if (tiers.has("complex")) bases.complex = createComplex(tasks.complex.base);
  console.log(`Eval projects at ${JSON.stringify(bases)}`);
  const capMs = (tier: Tier) =>
    (tier === "complex" ? tasks.complex.capMinutes : tasks.capMinutes) * 60_000;

  // One issue per trial, with its task's brief, approved as the person would.
  const issues = chosen.map((trial) => {
    const all = trial.tier === "complex" ? tasks.complex.tasks : tasks.tasks;
    const { tempts: _tempts, expect: _expect, ...task } = all[trial.task];
    const brief = { project: projects[trial.tier].name, type: "feature", ...task };
    const { id } = lastJson<{ id: string }>(ctrl(["draft", "-"], JSON.stringify(brief)));
    ctrl(["approve", projects[trial.tier].name, id, "--yes"]);
    return id;
  });

  // Each trial's result, written as it ends, so a round that stops early keeps what it graded.
  const results = new Map<string, object>(
    chosen.map((trial, i) => [issues[i], { issue: issues[i], ...trial, end: "waiting" }]),
  );
  const save = () =>
    writeFileSync(
      join(out, "results.json"),
      `${JSON.stringify({ bases, results: [...results.values()] }, null, 2)}\n`,
    );
  save();

  const queue = chosen.map((trial, i) => ({ trial, issue: issues[i] }));
  const active = new Set<Run>();
  while (queue.length || active.size) {
    // Start trials while there is room, one dispatch at a time.
    while (active.size < atOnce && queue.length) {
      const { trial, issue } = queue.shift()!;
      const startedMs = Date.now();
      const output = await dispatch(issue, trial, bases[trial.tier]!);
      const runId = (/"runId":"([^"]+)"/.exec(output) ?? [])[1];
      console.log(
        `${issue} ${trial.tier}/${trial.task} ${trial.builder}/${trial.reviewer}: ${runId ?? `not dispatched: ${output.trim().split("\n").at(-1)}`}`,
      );
      if (!runId) {
        results.set(issue, { issue, ...trial, end: "not dispatched", output: output.trim() });
        save();
        continue;
      }
      active.add({ issue, trial, runId, end: "", startedMs });
      results.set(issue, { issue, ...trial, runId, end: "running" });
      save();
    }

    for (const run of active) {
      const current = await view(run.trial.host, run.runId!);
      const status = current?.status;
      const prompt = current?.prompt;
      if (prompt?.kind === "preview") {
        spawnSync("ctrl", ["run", "answer", run.runId!, "approve", "--host", run.trial.host], {
          env,
          encoding: "utf8",
        });
        continue;
      }
      // A recovery prompt retries on its own; the cap ends one that does not recover.
      const stopped = prompt?.kind === "decision" || prompt?.kind === "pr";
      const done = !!status && (isEnded(status) || stopped);
      const timedOut = Date.now() - run.startedMs > capMs(run.trial.tier);
      if (!done && !timedOut) continue;
      run.end =
        timedOut && !done ? "timed out" : status === "reviewed" ? "reviewed" : `stopped: ${status}`;
      const container = current?.container;
      const patch = container ? finalChange(run.trial.host, container, bases[run.trial.tier]!) : "";
      const verdicts = container ? verdictFiles(run.trial.host, container) : {};
      if (container && !done) {
        unfinishedSessions(run.trial.host, container, join(out, `${run.issue}.unfinished`));
      }
      // A reviewed run closes as done; any other is stopped, keeping its logs the same way.
      const close = ["close", projects[run.trial.tier].name, run.issue];
      if (status !== "reviewed") close.push("--keep-open");
      spawnSync("ctrl", close, { env, encoding: "utf8" });
      run.endedMs = Date.now();
      active.delete(run);
      console.log(
        `${run.issue}: ${run.end} after ${Math.round((run.endedMs - run.startedMs) / 60_000)} min`,
      );
      writeFileSync(join(out, `${run.issue}.patch`), patch);
      writeFileSync(
        join(out, `${run.issue}.verdicts.json`),
        `${JSON.stringify(verdicts, null, 2)}\n`,
      );
      results.set(run.issue, grade(run, patch, verdicts));
      save();
    }
    if (active.size) await sleep(pollMs);
  }

  report([...results.values()] as Record<string, unknown>[]);
  for (const tier of tiers) {
    rmSync(join(evalRoot, projects[tier].name), { recursive: true, force: true });
  }
};

if (import.meta.main) await main();
