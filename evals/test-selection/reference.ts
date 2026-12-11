// The test-selection eval's reference trials: each scenario's patch on a base commit, checked with
// `pnpm check` the way a run's sandbox checks it, recording which test files ran and how long the
// check took. No agents. Run by hand on the Mac, from the checkout in the dev shell, with Docker:
//
//   node evals/test-selection/reference.ts <base commit> <layout> <label> [scenario id…]
//
// <layout> picks each scenario's patch for the code as it is at the base: cli (commands in the CLI
// entry point) or commands (handlers in src/commands/). Results go to results/<label>/reference/.
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { dockerResources, limitsFor } from "../../src/limits.ts";
import { compareTests, type Scenario } from "./grade.ts";

const here = dirname(fileURLToPath(import.meta.url));
const checkout = join(here, "../..");
const image = "or-runner-sandbox:local";
const store = "or-eval-pnpm-store";
// The share of one of four runs on this machine, as the eval's agent rounds run them.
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

// Inside the sandbox: install, wrap vitest, then time pnpm check, against the base, or, without
// one, of everything, with Nx's cache off.
const script = (base: string | undefined, workers: number) =>
  [
    "set -u",
    "git config --global safe.directory '*'",
    "git clone -q -b staging /in/repo.bundle /workspace/repo && cd /workspace/repo",
    "pnpm install --frozen-lockfile --store-dir /store > /reports/install.log 2>&1 || { echo install > /reports/failed; exit 0; }",
    'export REAL_VITEST="$(readlink -f node_modules/vitest/vitest.mjs)"',
    `printf '%s\\n' '${vitestWrapper.replace(/'/g, "'\\''")}' > node_modules/.bin/vitest`,
    "chmod +x node_modules/.bin/vitest",
    "start=$(date +%s%3N)",
    `${base ? `NX_BASE=${base} ` : ""}NX_SKIP_NX_CACHE=true NX_DAEMON=false NX_NO_CLOUD=true ` +
      `OR_CPUS=${workers} NX_PARALLEL=${workers} VITEST_MAX_WORKERS=${workers} ` +
      "pnpm check > /reports/check.log 2>&1",
    "echo $? > /reports/exit",
    "echo $(( $(date +%s%3N) - start )) > /reports/ms",
  ].join("\n");

// The test files a trial's vitest reports name, relative to the repository, with their seconds.
const testsRan = (reports: string) => {
  const ran = new Map<string, number>();
  for (const file of readdirSync(reports).filter((name) => name.startsWith("vitest-"))) {
    const report = JSON.parse(readFileSync(join(reports, file), "utf8")) as {
      testResults?: { name: string; startTime?: number; endTime?: number }[];
    };
    for (const result of report.testResults ?? []) {
      const path = relative("/workspace/repo", result.name);
      ran.set(path, ((result.endTime ?? 0) - (result.startTime ?? 0)) / 1000);
    }
  }
  return ran;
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

// A patch on the base, committed and checked in a sandbox with one run's share of this machine.
// `selective` checks against the base, as a run does; otherwise the whole check runs.
export const checkPatch = (
  patch: string | undefined,
  base: string,
  reports: string,
  selective: boolean,
) => {
  const work = mkdtempSync(join(tmpdir(), "or-eval-"));
  try {
    const repo = join(work, "repo");
    sh("git", ["clone", "-q", "--no-hardlinks", checkout, repo]);
    sh("git", ["checkout", "-q", "-B", "staging", base], repo);
    if (patch && readFileSync(patch, "utf8").trim()) sh("git", ["apply", "--index", patch], repo);
    sh(
      "git",
      ["-c", "user.name=eval", "-c", "user.email=eval@localhost"].concat([
        "commit",
        "-q",
        "--allow-empty",
        "-m",
        "eval",
      ]),
      repo,
    );
    mkdirSync(join(work, "in"));
    sh("git", ["bundle", "create", "-q", join(work, "in/repo.bundle"), "staging"], repo);
    rmSync(reports, { recursive: true, force: true });
    mkdirSync(reports, { recursive: true });
    const limits = limitsFor(dockerResources(process.env), runsPerHost);
    const memory = String(limits.memoryBytes);
    const fullBase = sh("git", ["rev-parse", base], repo);
    const volumes = [`${join(work, "in")}:/in:ro`, `${reports}:/reports`, `${store}:/store`];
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
      script(selective ? fullBase : undefined, limits.workers),
    ]);
    if (existsSync(join(reports, "failed"))) {
      throw new Error(`The install failed; see ${join(reports, "install.log")}.`);
    }
    return {
      exit: Number(readFileSync(join(reports, "exit"), "utf8")),
      seconds: Number(readFileSync(join(reports, "ms"), "utf8")) / 1000,
      cpus: limits.cpus,
      ran: Object.fromEntries([...testsRan(reports)].sort()),
    };
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
};

export const runScenario = (scenario: Scenario, base: string, layout: string, out: string) => {
  const patch = scenario.patches[layout];
  if (patch === undefined) throw new Error(`${scenario.id} has no ${layout} patch.`);
  const reports = join(out, scenario.id);
  const checked = checkPatch(patch ? join(here, "patches", patch) : undefined, base, reports, true);
  const result = {
    id: scenario.id,
    ...checked,
    ...compareTests(scenario, Object.keys(checked.ran), layout),
  };
  writeFileSync(join(reports, "result.json"), `${JSON.stringify(result, null, 2)}\n`);
  return result;
};

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [base, layout, label, ...only] = process.argv.slice(2);
  if (!base || !layout || !label) {
    console.error(
      "Usage: node evals/test-selection/reference.ts <base commit> <cli|commands> <label> [scenario id…]",
    );
    process.exit(2);
  }
  const { scenarios } = JSON.parse(readFileSync(join(here, "scenarios.json"), "utf8")) as {
    scenarios: Scenario[];
  };
  const chosen = scenarios.filter((scenario) => only.length === 0 || only.includes(scenario.id));
  const out = join(here, "results", label, "reference");
  mkdirSync(out, { recursive: true });
  prepareStore();
  for (const scenario of chosen) {
    process.stdout.write(`${scenario.id}: `);
    const result = runScenario(scenario, base, layout, out);
    console.log(
      `${result.pass ? "pass" : "FAIL"}  ${result.seconds.toFixed(0)} s  exit ${result.exit}  ran ${Object.keys(result.ran).length}  missing ${result.missing.length}  extra ${result.extra.length}`,
    );
  }
  // The summary covers every scenario checked under this label, reruns included.
  const all = scenarios
    .map((scenario) => join(out, scenario.id, "result.json"))
    .filter((file) => existsSync(file))
    .map((file) => JSON.parse(readFileSync(file, "utf8")) as object);
  writeFileSync(
    join(out, "summary.json"),
    `${JSON.stringify({ base, layout, results: all }, null, 2)}\n`,
  );
}
