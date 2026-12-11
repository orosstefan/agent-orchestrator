// The build-review eval's check of a task's change in the runner's sandbox image. A complex task's
// change and hidden tests go on the orchestrator at the tier's base commit, checked with `pnpm check`
// the way a run's sandbox checks it, against the base. Run on the Mac, in the dev shell, with
// Docker:
//
//   node evals/build-review/sandbox.ts <task> [patch]
//
// A small task's change is checked on project/ with its own check, and its hidden test is run with
// node --test. Without a patch it checks the task's reference patch, reference/<task>.patch. It
// prints the check's exit and the hidden tests' results.
import { spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { dockerResources, limitsFor } from "../../src/limits.ts";

const here = dirname(fileURLToPath(import.meta.url));
const checkout = join(here, "../..");
const image = "or-runner-sandbox:local";
const store = "or-eval-pnpm-store";
// One run's share of this machine, as four runs at a time get it.
const runsPerHost = 4;

const sh = (command: string, args: string[], cwd?: string) => {
  const result = spawnSync(command, args, { cwd, encoding: "utf8", maxBuffer: 1 << 28 });
  if (result.status !== 0) {
    throw new Error(`${command} ${args.join(" ")} failed: ${result.stderr || result.stdout}`);
  }
  return result.stdout.trim();
};

// The vitest the sandbox runs: the real one, also writing its JSON report outside the repository.
const vitestWrapper = [
  "#!/bin/sh",
  'exec node "$REAL_VITEST" "$@" --reporter=default --reporter=json --outputFile.json=/reports/vitest-$(date +%s%N)-$$.json',
].join("\n");

const script = (base: string, workers: number) =>
  [
    "set -u",
    "git config --global safe.directory '*'",
    "git clone -q -b staging /in/repo.bundle /workspace/repo && cd /workspace/repo",
    "pnpm install --frozen-lockfile --store-dir /store > /reports/install.log 2>&1 || { echo install > /reports/failed; exit 0; }",
    'export REAL_VITEST="$(readlink -f node_modules/vitest/vitest.mjs)"',
    `printf '%s\\n' '${vitestWrapper.replace(/'/g, "'\\''")}' > node_modules/.bin/vitest`,
    "chmod +x node_modules/.bin/vitest",
    `NX_BASE=${base} NX_SKIP_NX_CACHE=true NX_DAEMON=false NX_NO_CLOUD=true ` +
      `OR_CPUS=${workers} NX_PARALLEL=${workers} VITEST_MAX_WORKERS=${workers} ` +
      "pnpm check > /reports/check.log 2>&1",
    "echo $? > /reports/exit",
  ].join("\n");

type Outcome = { file: string; test: string; passed: boolean };

// Each test of the hidden test files the trial's vitest reports name.
const hiddenResults = (reports: string): Outcome[] =>
  readdirSync(reports)
    .filter((name) => name.startsWith("vitest-"))
    .flatMap((name) => {
      const report = JSON.parse(readFileSync(join(reports, name), "utf8")) as {
        testResults?: {
          name: string;
          assertionResults?: { fullName: string; status: string }[];
        }[];
      };
      return (report.testResults ?? [])
        .filter((result) => result.name.endsWith(".hidden.test.ts"))
        .flatMap((result) =>
          (result.assertionResults ?? []).map((test) => ({
            file: relative("/workspace/repo", result.name),
            test: test.fullName,
            passed: test.status === "passed",
          })),
        );
    });

// The hidden test files of a task, relative to the repository.
export const hiddenFiles = (task: string) => {
  const root = join(here, "hidden-orchestrator", task);
  const walk = (dir: string): string[] =>
    readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
      entry.isDirectory() ? walk(join(dir, entry.name)) : [relative(root, join(dir, entry.name))],
    );
  return walk(root);
};

// Runs `script` in a sandbox with one run's share of this machine, `input` at /in, read-only,
// and `reports` at /reports, emptied first. The script writes /reports/failed when the install
// fails.
const inSandbox = (input: string, reports: string, script: (workers: number) => string) => {
  rmSync(reports, { recursive: true, force: true });
  mkdirSync(reports, { recursive: true });
  const limits = limitsFor(dockerResources(process.env), runsPerHost);
  const memory = String(limits.memoryBytes);
  const volumes = [`${input}:/in:ro`, `${reports}:/reports`, `${store}:/store`];
  sh("docker", [
    "run",
    "--rm",
    "-u",
    "node",
    "--cpus",
    String(limits.cpus),
    "--memory",
    memory,
    "--memory-swap",
    memory,
    ...volumes.flatMap((volume) => ["-v", volume]),
    image,
    "bash",
    "-c",
    script(limits.workers),
  ]);
  if (existsSync(join(reports, "failed"))) {
    throw new Error(`The install failed; see ${join(reports, "install.log")}.`);
  }
};

// The pnpm store volume belongs to the sandbox's user, so installs after the first are quick.
export const prepareStore = () =>
  sh("docker", [
    "run",
    "--rm",
    "-u",
    "root",
    "-v",
    `${store}:/store`,
    image,
    "chown",
    "node:node",
    "/store",
  ]);

// A small task's change on project/, checked with its own pnpm check, and the task's hidden test
// run beside it with node --test, as hidden/<task>.test.ts next to project/.
export const checkSmallInSandbox = (task: string, patch: string, reports: string) => {
  const work = mkdtempSync(join(tmpdir(), "or-eval-"));
  try {
    const project = join(work, "project");
    cpSync(join(here, "project"), project, {
      recursive: true,
      filter: (source) => !source.includes("node_modules"),
    });
    sh("git", ["init", "-q", project]);
    if (readFileSync(patch, "utf8").trim()) sh("git", ["apply", patch], project);
    mkdirSync(join(work, "hidden"));
    cpSync(join(here, "hidden", `${task}.test.ts`), join(work, "hidden", `${task}.test.ts`));
    inSandbox(work, reports, () =>
      [
        "set -u",
        "cp -R /in/. /workspace/ && cd /workspace/project",
        "pnpm install --frozen-lockfile --store-dir /store > /reports/install.log 2>&1 || { echo install > /reports/failed; exit 0; }",
        "pnpm check > /reports/check.log 2>&1; echo $? > /reports/exit",
        `cd /workspace && node --test --test-reporter=tap hidden/${task}.test.ts > /reports/hidden.log 2>&1; true`,
      ].join("\n"),
    );
    const tap = readFileSync(join(reports, "hidden.log"), "utf8");
    const summary = (name: string) =>
      Number(new RegExp(`^# ${name} (\\d+)`, "m").exec(tap)?.[1] ?? 0);
    return {
      exit: Number(readFileSync(join(reports, "exit"), "utf8")),
      hidden: { passed: summary("pass"), failed: summary("fail") },
      // The hidden tests that failed, by name.
      failedTests: [...tap.matchAll(/^\s*not ok \d+ - (.*)$/gm)].map((match) => match[1]),
    };
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
};

// The change and the task's hidden tests on the base, committed and checked in a sandbox.
// `reports` receives vitest's reports and the check's log.
export const checkInSandbox = (task: string, base: string, patch: string, reports: string) => {
  const work = mkdtempSync(join(tmpdir(), "or-eval-"));
  try {
    const repo = join(work, "repo");
    sh("git", ["clone", "-q", "--no-hardlinks", checkout, repo]);
    sh("git", ["checkout", "-q", "-B", "staging", base], repo);
    if (readFileSync(patch, "utf8").trim()) sh("git", ["apply", "--index", patch], repo);
    cpSync(join(here, "hidden-orchestrator", task), repo, { recursive: true });
    sh("git", ["add", "-A"], repo);
    sh(
      "git",
      ["-c", "user.name=eval", "-c", "user.email=eval@localhost", "commit", "-q", "-m", "eval"],
      repo,
    );
    mkdirSync(join(work, "in"));
    sh("git", ["bundle", "create", "-q", join(work, "in/repo.bundle"), "staging"], repo);
    const fullBase = sh("git", ["rev-parse", base], repo);
    inSandbox(join(work, "in"), reports, (workers) => script(fullBase, workers));
    const hidden = hiddenResults(reports);
    const ran = new Set(hidden.map((outcome) => outcome.file));
    return {
      exit: Number(readFileSync(join(reports, "exit"), "utf8")),
      hidden,
      // Hidden test files the check did not run: a failure to compile or select them.
      notRun: hiddenFiles(task).filter((file) => !ran.has(file)),
    };
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
};

if (import.meta.main) {
  const [task, patchArg] = process.argv.slice(2);
  if (!task) throw new Error("Usage: node evals/build-review/sandbox.ts <task> [patch]");
  const tasks = JSON.parse(readFileSync(join(here, "tasks.json"), "utf8")) as {
    tasks: Record<string, unknown>;
    complex: { base: string; tasks: Record<string, unknown> };
  };
  if (!tasks.complex.tasks[task] && !tasks.tasks[task]) throw new Error(`No task ${task}.`);
  const patch = patchArg ?? join(here, "reference", `${task}.patch`);
  const reports = join(here, "results", "sandbox", task);
  prepareStore();
  const result = tasks.tasks[task]
    ? checkSmallInSandbox(task, patch, reports)
    : checkInSandbox(task, tasks.complex.base, patch, reports);
  console.log(JSON.stringify(result, null, 2));
  console.log(`Check log: ${join(reports, "check.log")}`);
}
