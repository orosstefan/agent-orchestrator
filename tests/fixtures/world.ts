// The base of every runner-command test's world: its own folders, an environment that keeps ctrl
// away from the user's state and points it at the world's tools, and ctrl to run there. The seam
// fixtures (project store, orchestrator checkout, host tools, remote host, Herdr, runner) add
// their part onto the same object, so a test file takes only the seams it uses.
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, expect } from "vitest";
import { runCtrl, type Commands } from "./in-process.ts";

export const cli = fileURLToPath(new URL("../../src/cli.ts", import.meta.url));

export type { Commands };

export const world = (commands: Commands = {}) => {
  const w = {
    commands: { ...commands },
    root: "",
    // Where ctrl writes telemetry, away from the user's own state folder.
    state: "",
    // The host's runner folder, short enough for socket paths.
    runnerDir: "",
    bin: "",
    env: {} as NodeJS.ProcessEnv,
    home: () => join(w.root, "home"),
    // Where ctrl finds the orchestrator's checkout.
    orchestrator: () => join(w.home(), "Spaces", "orchestrator"),
    // Runs ctrl in this process, as ctrl runs a command: the handler the file registered for
    // it, with the world's environment and folder, the input on stdin, and its output kept.
    // `env` adds to the world's environment.
    ctrl: (args: string[], options: { input?: string; env?: NodeJS.ProcessEnv } = {}) =>
      runCtrl(w.commands, args, {
        env: { ...w.env, ...options.env },
        cwd: w.root,
        input: options.input,
      }),
    sh: (cwd: string, command: string, args: string[]) => {
      const result = spawnSync(command, args, { cwd, env: w.env, encoding: "utf8" });
      expect(result.status, result.stderr).toBe(0);
      return result.stdout.trim();
    },
  };

  // The process's own environment while the file runs, so nothing a command starts without an
  // environment of its own reaches the user's tools or state.
  let processEnv: NodeJS.ProcessEnv | undefined;
  beforeAll(() => {
    w.root = realpathSync(mkdtempSync(join(tmpdir(), "ctrl-runner-")));
    w.runnerDir = realpathSync(mkdtempSync("/tmp/ehr-"));
    w.state = join(w.root, "state");
    w.bin = join(w.root, "bin");
    mkdirSync(w.bin);
    mkdirSync(w.home(), { recursive: true });
    w.env = {
      PATH: `${w.bin}:${process.env.PATH}`,
      HOME: w.home(),
      XDG_STATE_HOME: w.state,
      GIT_CONFIG_NOSYSTEM: "1",
      // The projects are the folders with a store in this root.
      OR_PROJECT_ROOTS: w.root,
      CTRL_ROOT: w.orchestrator(),
      OR_RUNNER_DIR: w.runnerDir,
      OR_MIN_FREE_GB: "0",
      CTRL_RUNNER_SERVE: join(w.bin, "fake-workerd"),
      CTRL_RUNNER_WAIT: "2",
      DO_NOT_TRACK: "1",
      // The tests dispatch many runs and close none: the host's cap is for the tests of the cap.
      OR_MAX_RUNS: "100",
    };
    processEnv = process.env;
    process.env = w.env;
  });

  afterAll(() => {
    if (processEnv) process.env = processEnv;
    if (w.root) rmSync(w.root, { recursive: true, force: true });
    if (w.runnerDir) rmSync(w.runnerDir, { recursive: true, force: true });
  });

  return w;
};

export type World = ReturnType<typeof world>;
