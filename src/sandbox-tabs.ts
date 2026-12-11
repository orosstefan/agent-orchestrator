// The run's tabs that open its sandbox: `ctrl run logs` follows a log in it, `ctrl run shell`
// opens a shell in its checkout, and `ctrl run agent` runs the builder's, reviewer's, or
// resolver's interactive Claude Code or Codex right in the tab. Each waits for the sandbox first, and runs
// in the foreground of its tab until the tab closes.
import { createInterface } from "node:readline";
import type { Readable } from "node:stream";
import type { Mux } from "@orchestrator/mux";
import { run, runAsync } from "./process.ts";
import type { RunClient } from "./run-tab.ts";

export type SandboxTabOptions = {
  runId: string;
  client: Pick<RunClient, "view">;
  env: NodeJS.ProcessEnv;
  write: (text: string) => void;
  // How often the tab looks for the sandbox and the agent's next turn, and how long it waits
  // for the sandbox, in milliseconds.
  intervals?: { poll: number; handOver: number; paste: number; giveUp: number };
  // Ends an agent tab after its current session, as closing the tab would.
  signal?: AbortSignal;
  // What the person types while a resolution holds the builder tab; the terminal by default.
  input?: Readable;
};

const defaults = { poll: 1000, handOver: 2000, paste: 500, giveUp: 15 * 60_000 };
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// Runs a command with the tab's terminal, and resolves to its exit status.
const foreground = async (command: string, args: string[], env: NodeJS.ProcessEnv) =>
  (await runAsync(command, args, { env, stdio: "inherit", allowFailure: true })).status;

// Runs a command without the terminal: its output, or undefined when it fails.
const quiet = async (command: string, args: string[], env: NodeJS.ProcessEnv) => {
  try {
    return (await runAsync(command, args, { env, stdio: ["ignore", "pipe", "pipe"] })).stdout;
  } catch {
    return undefined;
  }
};

// The run's container, once the runner names it and Docker runs it.
const waitForContainer = async ({ runId, client, env, write, intervals }: SandboxTabOptions) => {
  const { poll, giveUp } = { ...defaults, ...intervals };
  const started = Date.now();
  let said = false;
  for (;;) {
    let name: string | undefined;
    try {
      const container = (await client.view(Number.MAX_SAFE_INTEGER)).container;
      name = typeof container === "string" && container ? container : undefined;
    } catch {}
    if (name && (await quiet("docker", ["ps", "-q", "--filter", `name=^${name}$`], env))?.trim()) {
      return name;
    }
    if (!said) write(`Waiting for the sandbox of ${runId}…\n`);
    said = true;
    if (Date.now() - started > giveUp) {
      throw new Error(`No sandbox for ${runId} after ${Math.round(giveUp / 60_000)} minutes.`);
    }
    await sleep(poll);
  }
};

// Follows one of the run's logs in its sandbox: checks or dev.
export const followLog = async (options: SandboxTabOptions, log: "checks" | "dev") => {
  const container = await waitForContainer(options);
  return foreground(
    "docker",
    ["exec", container, "tail", "-n", "+1", "-F", `/workspace/logs/${log}.log`],
    options.env,
  );
};

// A shell in the run's checkout, as the agents' user. It cannot reach GitHub: changes for the PR
// go through the builder tab or `ctrl run ask`, which take them through the checks and publish
// them.
export const openShell = async (options: SandboxTabOptions) => {
  const container = await waitForContainer(options);
  return foreground(
    "docker",
    ["exec", "-it", "-u", "node", "-w", "/workspace/repo", container, "bash"],
    options.env,
  );
};

// The builder's, reviewer's, or resolver's CLI, right in the tab. The first turn starts it in the sandbox
// (docker exec -it); a later builder turn is pasted into the same session through the tab's
// pane, the way you would type it; a turn that needs a new session (each review, and a
// resolution's first turn) ends the
// running CLI, and the tab starts another. You can watch it and type to it at any time. Runs
// until the tab closes, or `signal` aborts.
export const runAgent = async (
  options: SandboxTabOptions & {
    role: "builder" | "reviewer" | "resolver";
    mux: Pick<Mux, "paste" | "press">;
    paneId: string;
  },
) => {
  const { runId, role, env, write, mux, paneId } = options;
  const intervals = { ...defaults, ...options.intervals };
  const container = await waitForContainer(options);
  const agent = (...args: string[]) =>
    quiet("docker", ["exec", "-u", "node", container, "or-agent", ...args], env);
  // The agent's next turn: its name, and whether it continues the session or needs a new one.
  const nextTurn = async () => {
    const [turn, mode] = ((await agent("next", role)) ?? "").trim().split(" ");
    return turn ? { turn, mode } : undefined;
  };

  // While a CLI runs: pastes the next turn into it, or ends it when the turn needs a new
  // session, which the loop below then starts.
  let open = true;
  const handOver = async () => {
    while (open && !options.signal?.aborted) {
      await sleep(intervals.handOver);
      if (!open || (await agent("live", role)) === undefined) continue;
      const next = await nextTurn();
      if (!next) continue;
      if (next.mode === "new") {
        await agent("end", role);
        continue;
      }
      await agent("begin", role, next.turn);
      const prompt = await agent("prompt", next.turn);
      mux.paste(paneId, prompt ?? "");
      await sleep(intervals.paste);
      mux.press(paneId, "Enter");
    }
  };
  const handingOver = handOver();

  // While a conflict resolution runs, the runner stops the builder's CLI so nothing the person
  // asks of it edits the checkout. The tab waits for the resolution to end, then starts the CLI
  // again in its last session, ready for what the person asks next.
  const held = async () =>
    (await quiet("docker", ["exec", container, "test", "-e", "/workspace/resolving"], env)) !==
    undefined;
  // Also after the resumed CLI is stopped for the next resolution, which holds it again.
  const afterHold = async () => {
    while (role === "builder" && !options.signal?.aborted && (await held())) await holdOnce();
  };
  const holdOnce = async () => {
    write(
      "\n── held for a conflict resolution · type your request here: the builder gets it after ──\n",
    );
    // Requests typed meanwhile are kept, in order, for the builder's CLI to take once it is back.
    const queued: string[] = [];
    const reader = createInterface({ input: options.input ?? process.stdin, terminal: false });
    reader.on("line", (line) => {
      if (!line.trim()) return;
      queued.push(line);
      write(`  queued (${queued.length}).\n`);
    });
    try {
      while (!options.signal?.aborted && (await held())) await sleep(intervals.poll);
    } finally {
      reader.close();
    }
    if (options.signal?.aborted) return;
    const resumed = foreground(
      "docker",
      [
        "exec",
        tty ? "-it" : "-i",
        "-u",
        "node",
        "-e",
        `TERM=${env.TERM || "xterm-256color"}`,
        container,
        "or-agent",
        "resume",
        role,
      ],
      env,
    );
    // Once the CLI is up, the queued requests go into it as one message, as the person would
    // have typed them.
    if (queued.length) {
      await sleep(intervals.handOver * 3);
      mux.paste(paneId, queued.join("\n"));
      await sleep(intervals.paste);
      mux.press(paneId, "Enter");
    }
    await resumed;
    if (tty) run("stty", ["sane"], { stdio: "inherit", allowFailure: true });
  };

  const tty = Boolean(process.stdin.isTTY);
  write(`The ${role} of ${runId}: waiting for its first turn.\n`);
  try {
    while (!options.signal?.aborted) {
      const next = await nextTurn();
      if (!next) {
        // A builder that is idle, its CLI exited, is held and brought back the same way.
        await afterHold();
        await sleep(intervals.handOver);
        continue;
      }
      await foreground(
        "docker",
        [
          "exec",
          tty ? "-it" : "-i",
          "-u",
          "node",
          "-e",
          `TERM=${env.TERM || "xterm-256color"}`,
          container,
          "or-agent",
          "run",
          role,
          next.turn,
        ],
        env,
      );
      if (tty) run("stty", ["sane"], { stdio: "inherit", allowFailure: true });
      await afterHold();
      write(`\n── ${next.turn} ended · waiting for the next turn ──\n`);
    }
  } finally {
    open = false;
    await handingOver;
  }
  return 0;
};
