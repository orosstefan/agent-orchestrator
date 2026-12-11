// ctrl, run in the test's own process as ctrl runs a command: the handler a test file registered
// for it, with an environment, folder, and input of the test's, and its output kept. A test file
// imports the handlers of the commands it runs, so a change to a command reruns only the files
// that run it.
import { Readable, Writable } from "node:stream";
import { loadSecrets } from "../../src/commands/secrets-source.ts";
import { invoke, type Handler } from "../../src/commands/shared.ts";

export type Commands = Record<string, Handler>;

export type CtrlOptions = { env: NodeJS.ProcessEnv; cwd: string; input?: string };

// A stream that keeps what is written to it.
const capture = () => {
  let text = "";
  const stream = new Writable({
    write(chunk, _encoding, done) {
      text += String(chunk);
      done();
    },
  });
  return { stream, text: () => text };
};

export const runCtrl = async (commands: Commands, args: string[], options: CtrlOptions) => {
  const [name, ...rest] = args;
  const handler = Object.hasOwn(commands, name) ? commands[name] : undefined;
  if (!handler) {
    throw new Error(`This test file runs ctrl ${name}: pass its handler to the fixture.`);
  }
  const stdout = capture();
  const stderr = capture();
  const status = await invoke(loadSecrets(handler), rest, {
    env: options.env,
    cwd: options.cwd,
    stdin: Readable.from(options.input === undefined ? [] : [options.input]),
    stdout: stdout.stream,
    stderr: stderr.stream,
  });
  return { status, stdout: stdout.text(), stderr: stderr.text() };
};
