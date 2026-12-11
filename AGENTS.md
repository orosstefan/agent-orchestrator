# Orchestrator

While editing, run `ctrl test <file…>` on the specs or source files you changed. Before handing off a code change, run `ctrl check`: it checks what the change affects, the integration suite included when needed. In a sandbox, run `pnpm test <file…>`, the checkout's `ctrl test`, while editing, and `pnpm check` before handing off: with `NX_BASE`, the run's starting commit set by the runner, it is `nx affected -t check` against it; without it, `nx run-many -t check`, uncommitted edits included, and each project's tests are limited to files related to the change with `vitest --changed "$NX_BASE"`. With `NX_BASE` set, vitest refuses to run a whole suite. A command's tests call its handler in `src/commands/` in-process; only `tests/cli.test.ts` starts ctrl. Run `ctrl check --all` before merging, and after changing the toolchain.

## Runner design

- Agents reach GitHub through `gh`, which is signed in with the runner's token. `origin` is the user's SSH remote and asks for Touch ID, so agents leave `git fetch`, `pull`, `push`, and `ls-remote` on it to the user.
- Agents and run tabs act through `ctrl` alone. When they need something new, add a `ctrl` subcommand with the parameters they need.
- The run protocol, what `ctrl`, the run tabs, and the runner share about a run, is defined only in `packages/run-protocol`.
- workerd is the only long-running process. Everything else runs in the foreground of a visible Herdr tab.
