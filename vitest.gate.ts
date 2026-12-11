// The gate every unit-test config of this repository loads: in a run's sandbox, where the runner
// sets NX_BASE, vitest refuses to run a whole suite. Tests run there for the files a change
// touched (`pnpm test <file…>`), or for what it affects (`pnpm check`, whose test targets pass
// --changed); the whole suite is the runner's and the person's, with ctrl check --all.

// vitest options that take a value, so the value is not read as a file filter.
const valued = new Set([
  "--root",
  "-r",
  "--config",
  "-c",
  "--dir",
  "--maxWorkers",
  "--project",
  "--reporter",
  "--outputFile",
  "-t",
  "--testNamePattern",
  "--pool",
  "--changed",
  "--shard",
  "--environment",
]);
const commands = new Set(["run", "watch", "dev", "list", "bench"]);

// Whether vitest's arguments choose tests: files, related sources, or a change.
export const choosesTests = (args: string[]) => {
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === "related" || arg === "--changed" || arg.startsWith("--changed=")) return true;
    if (commands.has(arg)) continue;
    if (arg.startsWith("-")) {
      if (valued.has(arg)) i += 1;
      continue;
    }
    return true;
  }
  return false;
};

// vitest's arguments, after its own script in the process's arguments.
const vitestArgs = (argv: string[]) => {
  const at = argv.findIndex((arg) => /(^|\/)vitest(\.mjs)?$/.test(arg));
  return at === -1 ? [] : argv.slice(at + 1);
};

export const refuseWholeSuite = (env = process.env, argv = process.argv) => {
  if (!env.NX_BASE?.trim() || vitestArgs(argv).length === 0) return;
  if (choosesTests(vitestArgs(argv))) return;
  throw new Error(
    "In a run's sandbox, vitest runs the tests a change needs, not a whole suite: run " +
      "`pnpm test <file…>` with the specs or source files you changed, or `pnpm check` for what " +
      "the change affects.",
  );
};
