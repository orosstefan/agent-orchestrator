// The one place ctrl starts a subprocess (git, gh, bd, nix, herdr, ssh, docker, sops, and the
// rest). An error from here always carries the last 50 lines of the command's combined output
// in `output`, whether the command exited non-zero, timed out, was killed by a signal, produced
// more output than the buffer holds, or never started. The recorder copies that tail into the
// error span's `or.output.tail`.
import { spawn, spawnSync, type StdioOptions } from "node:child_process";
import { constants } from "node:os";

export const outputLines = 50;

// The last `count` lines of a command's output.
export const lastLines = (text: string, count = outputLines) =>
  text.trimEnd().split("\n").slice(-count).join("\n");

const defaultMaxBuffer = 256 * 1024 * 1024;

export type RunOptions = {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  input?: string | Buffer;
  stdio?: StdioOptions;
  // Milliseconds after which the command is killed and the call fails.
  timeout?: number;
  // Bytes of output (each of stdout and stderr) beyond which the call fails.
  maxBuffer?: number;
  // Names the command in a failure's message: "<what> failed: …". Defaults to the command and
  // its first argument.
  what?: string;
  // Return a non-zero exit instead of throwing, for a caller that acts on the status. A command
  // that never started, timed out, was killed, or overflowed its buffer still throws.
  allowFailure?: boolean;
};

export type Output = { status: number; stdout: string; stderr: string };

// An error that carries the last lines of the command output that explains it.
export class CommandError extends Error {
  output: string;
  // Set when the command failed on another host, which recorded the error there as it happened.
  recordedOnHost = false;
  constructor(message: string, ...outputs: (string | Buffer | null | undefined)[]) {
    super(message);
    this.name = "CommandError";
    const text = outputs
      .map((part) => part?.toString() ?? "")
      .filter(Boolean)
      .join("\n");
    this.output = text ? lastLines(text, outputLines) : "";
  }
}

const described = (command: string, args: string[], what?: string) =>
  what ?? `${command}${args[0] === undefined ? "" : ` ${args[0]}`}`;

const detailOf = (stdout: string, stderr: string, fallback: string) =>
  stderr.trim() || stdout.trim() || fallback;

// The failure of a command that did not simply exit zero, or undefined when it did.
const failureOf = (
  command: string,
  what: string,
  result: {
    error?: Error;
    status: number | null;
    signal: NodeJS.Signals | null;
    stdout: string;
    stderr: string;
  },
  options: { timeout?: number; allowFailure?: boolean },
) => {
  const { error, status, signal, stdout, stderr } = result;
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  if (code === "ENOENT") {
    return new CommandError(`Could not find ${command} on PATH.`, stdout, stderr);
  }
  if (code === "ETIMEDOUT") {
    const seconds = options.timeout === undefined ? "" : ` after ${options.timeout / 1000} s`;
    return new CommandError(`${what} timed out${seconds}.`, stdout, stderr);
  }
  if (code === "ENOBUFS" || code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") {
    return new CommandError(`${what} produced more output than ctrl keeps.`, stdout, stderr);
  }
  if (error) return new CommandError(`Could not run ${command}: ${error.message}`, stdout, stderr);
  if (signal) return new CommandError(`${what} was killed by ${signal}.`, stdout, stderr);
  if (status !== 0 && !options.allowFailure) {
    return new CommandError(
      `${what} failed: ${detailOf(stdout, stderr, `exited ${status}`)}`,
      stdout,
      stderr,
    );
  }
  return undefined;
};

const start = (
  command: string,
  args: string[],
  options: RunOptions,
  encoding: "utf8" | "buffer",
) => {
  const { what, allowFailure: _allowFailure, maxBuffer, ...spawnOptions } = options;
  const result = spawnSync(command, args, {
    ...spawnOptions,
    encoding,
    maxBuffer: maxBuffer ?? defaultMaxBuffer,
  });
  const text = (value: string | Buffer | null | undefined) => value?.toString() ?? "";
  const failure = failureOf(
    command,
    described(command, args, what),
    { ...result, stdout: text(result.stdout), stderr: text(result.stderr) },
    options,
  );
  if (failure) throw failure;
  return result;
};

export const run = (command: string, args: string[], options: RunOptions = {}): Output => {
  const result = start(command, args, options, "utf8");
  return {
    status: result.status ?? 0,
    stdout: result.stdout?.toString() ?? "",
    stderr: result.stderr?.toString() ?? "",
  };
};

// The same, for a command whose output is bytes, as a Git pack is.
export const runBuffer = (command: string, args: string[], options: RunOptions = {}) => {
  const result = start(command, args, options, "buffer");
  return {
    status: result.status ?? 0,
    stdout: Buffer.isBuffer(result.stdout) ? result.stdout : Buffer.from(result.stdout ?? ""),
  };
};

// The same for a command that runs while ctrl waits for something else. `onStart` receives the
// child, for a caller that records its process ID or forwards signals to it. Resolves to the exit
// status, which is 128 plus the signal number for a signal; it rejects for a command that never
// started, timed out, or overflowed its buffer.
export const runAsync = (
  command: string,
  args: string[],
  options: RunOptions & {
    onStart?: (child: ReturnType<typeof spawn>) => void;
    // Takes the output as it arrives instead of keeping it, for a command that runs for long.
    onOutput?: (chunk: Buffer) => void;
  } = {},
) =>
  new Promise<Output & { signal: NodeJS.Signals | null }>((resolve, reject) => {
    const what = described(command, args, options.what);
    const maxBuffer = options.maxBuffer ?? defaultMaxBuffer;
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: options.env,
      stdio: options.stdio ?? ["ignore", "pipe", "pipe"],
    });
    options.onStart?.(child);
    let stdout = "";
    let stderr = "";
    let error: Error | undefined;
    const stop = (code: string, message: string) => {
      error ??= Object.assign(new Error(message), { code });
      child.kill("SIGKILL");
    };
    const keep = (current: string, chunk: Buffer) => {
      const next = current + chunk.toString();
      if (next.length > maxBuffer) {
        stop("ENOBUFS", "output buffer overflow");
        return next.slice(-maxBuffer);
      }
      return next;
    };
    const { onOutput } = options;
    child.stdout?.on("data", (chunk: Buffer) =>
      onOutput ? onOutput(chunk) : (stdout = keep(stdout, chunk)),
    );
    child.stderr?.on("data", (chunk: Buffer) =>
      onOutput ? onOutput(chunk) : (stderr = keep(stderr, chunk)),
    );
    // A child that exits before it reads its input closes the pipe: the write fails with EPIPE,
    // which is not an error of ours. The child's exit status reports what went wrong.
    child.stdin?.on("error", (stdinError: NodeJS.ErrnoException) => {
      if (stdinError.code !== "EPIPE") error ??= stdinError;
    });
    if (options.input !== undefined) child.stdin?.end(options.input);
    const timer =
      options.timeout === undefined
        ? undefined
        : setTimeout(() => stop("ETIMEDOUT", "timed out"), options.timeout);
    let settled = false;
    const settle = (status: number | null, signal: NodeJS.Signals | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const result = { error, status, signal, stdout, stderr };
      // A signal ctrl did not send is reported as the exit status a shell shows, when the caller
      // takes exit statuses.
      const sent = signal !== null && !error && options.allowFailure === true;
      const code = signal === null ? undefined : signalNumber(signal);
      const failure = sent ? undefined : failureOf(command, what, result, options);
      if (failure) return reject(failure);
      resolve({
        status: sent && code !== undefined ? 128 + code : (status ?? 0),
        stdout,
        stderr,
        signal,
      });
    };
    child.once("error", (spawnError) => {
      error ??= spawnError;
      if (child.pid === undefined) settle(null, null);
    });
    child.once("close", settle);
  });

const signalNumber = (signal: NodeJS.Signals) => constants.signals[signal] ?? 1;
