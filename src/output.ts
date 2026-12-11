// Where ctrl's output goes: the running command's streams, which are the process's for ctrl
// itself, and a test's own for a command it runs in-process.
import { AsyncLocalStorage } from "node:async_hooks";
import type { Writable } from "node:stream";
import { run, type RunOptions } from "./process.ts";

type Output = { stdout: Writable; stderr: Writable };

const output = new AsyncLocalStorage<Output>();
const current = (): Output =>
  output.getStore() ?? { stdout: process.stdout, stderr: process.stderr };

// Runs a command with streams of its own.
export const withOutput = <T>(streams: Output, run: () => T) => output.run(streams, run);

// A note or warning, on the command's stderr.
export const warn = (text: string) => {
  current().stderr.write(text);
};

// Whether the command writes to this process's own streams, so a tool it starts can write there
// directly, keeping its progress display: otherwise the tool's output is piped and shown.
export const onTerminal = () => {
  const { stdout, stderr } = current();
  return stdout === process.stdout && stderr === process.stderr;
};

// A piped tool's output, on the command's streams.
export const show = ({ stdout, stderr }: { stdout?: string; stderr?: string }) => {
  if (stdout) current().stdout.write(stdout);
  if (stderr) current().stderr.write(stderr);
};

// Runs a tool whose output the command passes on, such as nx or bd: on this terminal directly,
// or piped and then shown, with `input` on its stdin.
export const runShown = (command: string, args: string[], options: RunOptions) => {
  if (onTerminal() && options.input === undefined) {
    return run(command, args, { ...options, stdio: "inherit" });
  }
  const result = run(command, args, { ...options, stdio: "pipe" });
  show(result);
  return result;
};
