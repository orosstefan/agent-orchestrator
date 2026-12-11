// What ctrl's command handlers share: the context a command runs in, its option parser, and the
// ways a command finds a run's issue and host.
import { existsSync } from "node:fs";
import { createInterface } from "node:readline/promises";
import type { Readable, Writable } from "node:stream";
import type { Issue } from "../approval.ts";
import type { IssueCommand } from "../commands.ts";
import { notReady, sshUnreachable } from "../host-check.ts";
import {
  forward,
  HostUnreachable,
  localHost,
  resolveHost,
  runClient,
  sshFailure,
  sshStatus,
  type RunHost,
} from "../host.ts";
import { bd, listProjects, resolveProject } from "../projects.ts";
import { runFolder, runnerDirFor } from "../run-host.ts";
import { withOutput } from "../output.ts";
import { inCommand, recordFailure, recordingErrors, type Target } from "../telemetry.ts";

// Where a command runs: the process's environment, folder, and streams for ctrl itself; others
// for a test that calls a handler directly.
export type Ctx = {
  env: NodeJS.ProcessEnv;
  cwd: string;
  stdin: Readable;
  stdout: Writable;
  stderr: Writable;
  // The usage text, for arguments a command does not take: ctrl's own, or a test's stand-in.
  usage?: string;
};

// A command's handler, given the arguments after the command's name; it resolves to the exit
// status, or throws an error ctrl prints.
export type Handler = (args: string[], ctx: Ctx) => Promise<number>;

// Arguments no command takes: the usage is printed, plainly with status 2, or as an error with
// status 1 where a command refuses what it parsed. Handlers hold no usage text, so a change to it
// reruns no command's tests.
export class UsageError extends Error {
  readonly status: 1 | 2;
  constructor(status: 1 | 2 = 2) {
    super("usage");
    this.status = status;
  }
}

// Runs a command's handler, as ctrl does and as a test does in-process: in a telemetry state and
// with a stderr of its own; an error it throws is printed, with status 1.
export const invoke = (handler: Handler, args: string[], ctx: Ctx): Promise<number> =>
  inCommand(() =>
    withOutput(ctx, async () => {
      try {
        return await handler(args, ctx);
      } catch (error) {
        if (error instanceof UsageError) {
          const usage = ctx.usage ?? "Usage: see ctrl --help.";
          ctx.stderr.write(`${error.status === 1 ? "ctrl: " : ""}${usage}\n`);
          return error.status;
        }
        ctx.stderr.write(`ctrl: ${(error as Error).message}\n`);
        return 1;
      }
    }),
  );

// One line of JSON on stdout: what most commands answer.
export const print = (ctx: Ctx, value: unknown) => {
  ctx.stdout.write(`${typeof value === "string" ? value : JSON.stringify(value)}\n`);
};

// Everything on stdin, as text, when it is not this process's own: what a tool that would read
// this terminal reads instead.
export const pipedInput = async (ctx: Ctx) =>
  ctx.stdin === process.stdin ? undefined : await readInput(ctx);

// Everything on stdin, as text.
export const readInput = async (ctx: Ctx) => {
  const chunks: Buffer[] = [];
  for await (const chunk of ctx.stdin) chunks.push(Buffer.from(chunk as Buffer));
  return Buffer.concat(chunks).toString("utf8");
};

// Splits --name value options from positional arguments.
export const parseOptions = (args: string[], allowed: string[], flags: string[] = []) => {
  const positional: string[] = [];
  const options: Record<string, string> = {};
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (!arg.startsWith("--")) {
      positional.push(arg);
      continue;
    }
    const name = arg.slice(2);
    if (flags.includes(name)) {
      options[name] = "true";
      continue;
    }
    if (!allowed.includes(name) || args[i + 1] === undefined) {
      throw new Error(`Unknown or incomplete option ${arg}.`);
    }
    options[name] = args[(i += 1)];
  }
  return { positional, options };
};

// Resolves false when input ends before an answer, so piped or closed stdin never approves. The
// answer is the first line, taken as it arrives, before the end of input that follows it closes
// the prompt.
export const confirm = (ctx: Ctx, question: string) =>
  new Promise<boolean>((resolve) => {
    const prompt = createInterface({ input: ctx.stdin, output: ctx.stdout });
    prompt.once("line", (answer) => {
      resolve(/^y(es)?$/i.test(answer.trim()));
      prompt.close();
    });
    prompt.once("close", () => resolve(false));
    ctx.stdout.write(question);
  });

// Waits for Enter on stdin; false when stdin ends, so there is no one to retry.
export const waitForEnter = (ctx: Ctx) => () =>
  new Promise<boolean>((resolve) => {
    const done = (value: boolean) => {
      ctx.stdin.off("data", onData).off("end", onEnd).pause();
      resolve(value);
    };
    const onData = () => done(true);
    const onEnd = () => done(false);
    ctx.stdin.on("data", onData).on("end", onEnd).resume();
  });

// The issue a run belongs to, from the run_id in the stores of the projects the run's name starts
// with. It needs neither the runner nor the host.
export const issueOfRun = (runId: string, env: NodeJS.ProcessEnv) => {
  for (const { project } of listProjects(env).projects) {
    if (!runId.startsWith(`${project}-`)) continue;
    try {
      const issues = JSON.parse(
        bd(resolveProject(project, env), ["list", "--all", "--limit", "0", "--json"]),
      ) as { id: string; metadata?: Record<string, unknown> | null }[];
      const found = issues.find((issue) => issue.metadata?.run_id === runId);
      if (found) return { project, issue: found.id };
    } catch {
      // Not this project's store; try the next.
    }
  }
  return undefined;
};

// Whether this machine holds the run: its folder is in this machine's runner folder. A run here
// is reached and described through its own runner, so run tabs never read the project stores.
export const runIsHere = (runId: string, env: NodeJS.ProcessEnv) =>
  existsSync(runFolder(runnerDirFor(env.HOME ?? "", env), runId).dir);

// The host of a run: the one named, this machine when it holds the run, or else the host the
// run's issue names in its project's store, which only the machine that dispatched it has.
export const hostOfRun = (runId: string, named: string | undefined, env: NodeJS.ProcessEnv) => {
  if (named) return resolveHost(named, env);
  if (runIsHere(runId, env)) return resolveHost(localHost, env);
  const found = issueOfRun(runId, env);
  if (!found) {
    throw new Error(`Run ${runId} is not on this machine, and no issue here names it.`);
  }
  const [issue] = JSON.parse(
    bd(resolveProject(found.project, env), ["show", found.issue, "--json"]),
  ) as Issue[];
  const name = issue?.metadata?.run_host;
  if (typeof name !== "string" || !name) {
    throw new Error(`${found.issue} names run ${runId} but no host for it.`);
  }
  return resolveHost(name, env);
};

// The issue a run command acts on, found when the command fails. A run on this machine names it
// through its own runner, so a run tab reads the project stores only when its runner does not
// answer; a run elsewhere is found in the project stores first.
export const runTarget =
  (runId: string, host: () => RunHost | undefined, env: NodeJS.ProcessEnv) =>
  async (): Promise<Target | undefined> => {
    const fromRunner = async () => {
      try {
        const view = await runClient(host() ?? resolveHost(localHost, env), runId).view(0);
        return { project: view.project, issue: view.issue };
      } catch {
        return undefined;
      }
    };
    const fromStores = () => {
      try {
        return issueOfRun(runId, env);
      } catch {
        return undefined;
      }
    };
    if (runIsHere(runId, env)) return (await fromRunner()) ?? fromStores();
    return fromStores() ?? (await fromRunner());
  };

// Runs a command that acts on an issue inside the one recorder of its errors.
export const acting = <T>(
  name: IssueCommand,
  target: Target | undefined | (() => Promise<Target | undefined>),
  run: () => T | Promise<T>,
  env: NodeJS.ProcessEnv,
) => recordingErrors(env, name, target, run);

// Runs `ctrl run follow`, `ctrl run answer`, or `ctrl run ask` on the run's host. The command
// records its own errors there, in the run's folder, where `ctrl trace` and `ctrl close` pull
// them from, so a command that ran and exited non-zero is not recorded here. Only a failure of
// the SSH connection itself is, with ssh's output.
export const forwardRun = async (host: RunHost, runId: string, args: string[], ctx: Ctx) => {
  const { env } = ctx;
  const startMs = Date.now();
  const { status, stderr } = await forward(host, args, env, ctx);
  if (status !== sshStatus) return status;
  const target = await runTarget(runId, () => host, env)();
  if (target) {
    recordFailure(
      env,
      target.project,
      target.issue,
      `run ${args[1]}`,
      startMs,
      sshFailure(host, { stderr }),
      { "or.run.id": runId },
    );
  }
  return status;
};

// A host whose SSH does not answer is refused as dispatch refuses any host that is not ready.
export const resolveRefusing = (name: string, env: NodeJS.ProcessEnv) => {
  try {
    return resolveHost(name, env);
  } catch (error) {
    if (!(error instanceof HostUnreachable)) throw error;
    throw new Error(notReady(error.host, [sshUnreachable(error.host, error.target, error.detail)]));
  }
};
