// Runs the sandbox's own commands, such as git.
import { spawnSync } from "node:child_process";

// A failure to report: the message for the person, as or-sandbox prints it on stderr.
export class Failure extends Error {}

export const fail = (message: string): never => {
  throw new Failure(message);
};

// Runs a command and returns its output without trailing whitespace, keeping leading spaces,
// which git status --porcelain uses; fails with its error output.
export const run = (
  command: string,
  args: string[],
  options: {
    cwd?: string;
    input?: string | Buffer;
    env?: NodeJS.ProcessEnv;
    raw?: boolean;
  } = {},
) => {
  const result = spawnSync(command, args, {
    cwd: options.cwd,
    input: options.input,
    env: options.env ?? process.env,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  if (result.error) fail(`${command} could not start: ${result.error.message}`);
  if (result.status !== 0) {
    fail(
      result.stderr.trim() ||
        result.stdout.trim() ||
        `${command} ${args[0]} exited ${result.status}`,
    );
  }
  return options.raw ? result.stdout : result.stdout.trimEnd();
};

// The same, for a command whose output is bytes, such as a git pack.
export const runBytes = (
  command: string,
  args: string[],
  options: { cwd?: string; input?: string | Buffer } = {},
) => {
  const result = spawnSync(command, args, {
    cwd: options.cwd,
    input: options.input,
    maxBuffer: 1024 * 1024 * 1024,
  });
  if (result.error) fail(`${command} could not start: ${result.error.message}`);
  if (result.status !== 0) {
    fail(result.stderr.toString().trim() || `${command} ${args[0]} exited ${result.status}`);
  }
  return result.stdout;
};
