// `ctrl check`: the orchestrator's own checks, run by Nx in the orchestrator. By default only what a
// change affects, against the merge base with main, uncommitted and untracked files included;
// on main, the uncommitted work. The runner's integration suite runs when the change reaches
// what it exercises (see its inputs in apps/runner/project.json); it needs Docker. Nx caches
// every check on its inputs, so --all is cheap for anything checked before, and
// --integration runs the integration suite fresh.
import { resolve } from "node:path";
import { run } from "./process.ts";
import { runShown, warn } from "./output.ts";

export type CheckScope = "affected" | "all" | "integration";

// Where the change starts: the merge base with main, or HEAD on main. Undefined without one,
// such as outside a Git checkout or without a main branch.
export const changeBase = (root: string, env: NodeJS.ProcessEnv) => {
  const git = (args: string[]) => {
    try {
      const result = run("git", args, { cwd: root, env, allowFailure: true });
      return result.status === 0 ? result.stdout.trim() : undefined;
    } catch {
      // Without Git there is no merge base.
      return undefined;
    }
  };
  const branch = git(["branch", "--show-current"]);
  if (branch === "main") return git(["rev-parse", "HEAD"]);
  return git(["merge-base", "HEAD", "main"]);
};

// What ctrl check runs: each project's checks, the runner's integration suite, and the build of the
// runtime package, which fails with the right hash when the lockfile moved past flake.nix. The
// last two need Docker and Nix, so a sandbox's pnpm check runs neither.
const targets = "check,integration,runtime";

// The Nx command for a scope, and what it checks, for the person running it.
export const checkCommand = (scope: CheckScope, root: string, env: NodeJS.ProcessEnv) => {
  if (scope === "integration") {
    // Fresh, never from the cache: Docker and the base image are not among its inputs.
    return {
      args: ["integration", "runner", "--skip-nx-cache"],
      note: "the runner's integration suite, fresh",
    };
  }
  const base = scope === "affected" ? changeBase(root, env) : undefined;
  if (base) {
    return {
      args: ["affected", "-t", targets, `--base=${base}`],
      note: `what changed since ${base.slice(0, 7)}`,
    };
  }
  return {
    args: ["run-many", "-t", targets],
    note: scope === "all" ? "every project" : "every project: no merge base with main",
  };
};

export const runCheck = (scope: CheckScope, root: string, env: NodeJS.ProcessEnv) => {
  const { args, note } = checkCommand(scope, root, env);
  warn(`ctrl check: ${note}\n`);
  // Nx compares the base with the working tree only while NX_HEAD is unset.
  const { NX_HEAD: _head, ...rest } = env;
  return runShown("nx", args, { cwd: root, env: rest, allowFailure: true }).status;
};

// ---- ctrl test ----

// The orchestrator's unit suites, each as its Nx test target runs it. The root's suite is limited to
// its own tests folder, so it never picks up another project's specs.
const suites = [
  { folder: "apps/runner/sandbox", args: ["--root", "apps/runner/sandbox"] },
  { folder: "apps/runner", args: ["--root", "apps/runner", "--config", "tests/vitest.config.ts"] },
  { folder: "packages/mux", args: ["--root", "packages/mux"] },
  { folder: "packages/run-protocol", args: ["--root", "packages/run-protocol"] },
  { folder: "", args: ["--dir", "tests"] },
];

const isSpec = (path: string) => path.endsWith(".test.ts");

const integrationFolder = "apps/runner/tests/integration";

// The Vitest runs for `ctrl test <file…>`: a spec runs in the suite that owns it; a source file
// runs every spec, in any suite, that imports it. Integration specs are left to integrationRuns.
// A name limits each run to the tests whose name matches.
export const testRuns = (files: string[], root: string, cwd: string, name?: string) => {
  const paths = resolvePaths(files, root, cwd).filter((path) => !isIntegration(path, root));
  const owner = (path: string) =>
    suites.find(({ folder }) => folder === "" || path.startsWith(`${root}/${folder}/`))!;
  return suites.flatMap((suite) => {
    const specs = paths.filter((path) => isSpec(path) && owner(path) === suite);
    const sources = paths.filter((path) => !isSpec(path));
    if (!specs.length && !sources.length) return [];
    // A spec is related to itself, so one related run covers both.
    return [
      [
        "related",
        "--run",
        "--passWithNoTests",
        ...suite.args,
        ...(name === undefined ? [] : ["-t", name]),
        ...specs,
        ...sources,
      ],
    ];
  });
};

const resolvePaths = (files: string[], root: string, cwd: string) => {
  const paths = files.map((file) => resolve(cwd, file));
  const outside = paths.find((path) => !path.startsWith(`${root}/`));
  if (outside) throw new Error(`${outside} is not in the orchestrator at ${root}.`);
  return paths;
};

const isIntegration = (path: string, root: string) =>
  path.startsWith(`${root}/${integrationFolder}/`);

// The Vitest run for the integration specs among the files, in the integration config, or none.
// Only whole specs run: the suite's other files are helpers.
export const integrationRun = (files: string[], root: string, cwd: string, name?: string) => {
  const paths = resolvePaths(files, root, cwd).filter((path) => isIntegration(path, root));
  const helper = paths.find((path) => !isSpec(path));
  if (helper) throw new Error(`${helper} is not an integration spec.`);
  if (!paths.length) return undefined;
  return [
    "run",
    "--root",
    "apps/runner",
    "--config",
    "tests/vitest.integration.config.ts",
    ...(name === undefined ? [] : ["-t", name]),
    ...paths,
  ];
};

// In a sandbox with a CPU limit, vitest uses at most OR_CPUS workers.
const withWorkers = (command: string, args: string[], env: NodeJS.ProcessEnv) =>
  command === "vitest" && /^[1-9][0-9]*$/.test(env.OR_CPUS ?? "")
    ? [...args, `--maxWorkers=${env.OR_CPUS}`]
    : args;

const runIn = (command: string, args: string[], root: string, env: NodeJS.ProcessEnv) =>
  runShown(command, withWorkers(command, args, env), { cwd: root, env, allowFailure: true }).status;

export const runTests = (
  files: string[],
  root: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
  name?: string,
) => {
  const unit = testRuns(files, root, cwd, name);
  const integration = integrationRun(files, root, cwd, name);
  let status = 0;
  if (integration) {
    try {
      if (run("docker", ["info"], { cwd: root, env, stdio: "ignore", allowFailure: true }).status) {
        throw new Error();
      }
    } catch {
      throw new Error("The integration tests need Docker running.");
    }
  }
  for (const args of unit) status = runIn("vitest", args, root, env) || status;
  if (integration) {
    // As the integration target does: build the Worker first, and never from Nx's cache.
    const built = runIn("nx", ["build", "runner", "--skip-nx-cache"], root, env);
    if (built) return status || built;
    status = runIn("vitest", integration, root, env) || status;
  }
  return status;
};
