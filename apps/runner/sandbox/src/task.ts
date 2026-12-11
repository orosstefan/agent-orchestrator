// A run's tasks, each with its files in runs/<name>.*. A command (.cmd) runs in the background
// (.sh), logged in its tab's log, and leaves .out and .exit. An agent turn is written as .prompt
// and .turn and queued for or-agent in the role's tab; or-agent leaves .result.json and .exit,
// and a review leaves its verdict in .verdict.json.
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { run } from "./command.ts";
import type { Started, TaskState, TurnUsage } from "./results.ts";
import { startUsage, taskUsage } from "./usage.ts";
import type { Workspace } from "./workspace.ts";

export type Agent = "claude" | "codex";

export type TaskSpec = {
  name: string;
  // The Herdr tab: an agent turn's role (builder or reviewer), or the log a command writes to.
  log: string;
  title: string;
  cwd: string;
};

const quote = (text: string) => `'${text.replaceAll("'", "'\\''")}'`;
const files = (ws: Workspace, name: string) => {
  mkdirSync(ws.runs, { recursive: true });
  return join(ws.runs, name);
};

export const startCommand = (ws: Workspace, spec: TaskSpec, command: string): Started => {
  const out = files(ws, spec.name);
  startUsage(out);
  mkdirSync(join(ws.logs, "tasks"), { recursive: true });
  const log = quote(join(ws.logs, `${spec.log}.log`));
  // The task's own output is kept apart from the tab's log, for `or-sandbox logs`.
  const taskLog = quote(join(ws.logs, "tasks", `${spec.name}.log`));
  const time = '"$(date -u +%H:%M:%S)"';
  const script = [
    "#!/bin/bash",
    "set -o pipefail",
    `cd ${quote(spec.cwd)}`,
    `printf '── %s · %s UTC ──\\n' ${quote(spec.title)} ${time} >> ${log}`,
    `bash ${quote(`${out}.cmd`)} < /dev/null 2>&1 | tee ${quote(`${out}.out`)} ${taskLog} >> ${log}`,
    "code=${PIPESTATUS[0]}",
    `printf '── exited %s · %s UTC ──\\n' "$code" ${time} >> ${log}`,
    `echo "$code" > ${quote(`${out}.exit`)}`,
    "",
  ].join("\n");
  // The command is a script of its own, so one that does not parse still ends with an exit.
  writeFileSync(`${out}.cmd`, `${command}\n`);
  writeFileSync(`${out}.sh`, script);
  spawn("bash", [`${out}.sh`], { detached: true, stdio: "ignore" }).unref();
  return { started: spec.name };
};

// The agent's login, from the runner, where the agent reads it: Claude Code's subscription token,
// or Codex's auth.json (base64), which Codex refreshes during turns.
const loginFile = (agent: Agent) =>
  agent === "claude" ? join(homedir(), ".or/claude-token") : join(homedir(), ".codex/auth.json");

const writeLogin = (agent: Agent, login: string) => {
  const file = loginFile(agent);
  mkdirSync(join(file, ".."), { recursive: true, mode: 0o700 });
  const content = agent === "claude" ? login : Buffer.from(login, "base64");
  writeFileSync(file, content, { mode: 0o600 });
};

// Builder turns go into one session; `fresh` starts a new one, as each review does. A review
// names its verdict file at the end of its prompt.
export const startTurn = (
  ws: Workspace,
  // A person turn is the person's request, queued like the runner's turns (ctrl run ask).
  spec: TaskSpec & { agent: Agent; fresh: boolean; verdict: boolean; person?: boolean },
  prompt: string,
  login?: string,
  nxBase?: string,
  // The agent CLI's environment, such as its retry settings, as JSON.
  agentEnv?: string,
): Started => {
  const out = files(ws, spec.name);
  startUsage(out);
  if (login) writeLogin(spec.agent, login);
  const verdict = spec.verdict ? `${out}.verdict.json` : undefined;
  writeFileSync(`${out}.prompt`, verdict ? `${prompt}\n\nVerdict file: ${verdict}` : prompt);
  writeFileSync(
    `${out}.turn`,
    JSON.stringify({
      role: spec.log,
      agent: spec.agent,
      cwd: spec.cwd,
      fresh: spec.fresh,
      verdict,
      nxBase,
      ...(agentEnv ? { env: JSON.parse(agentEnv) as Record<string, string> } : {}),
      ...(spec.person ? { person: true } : {}),
    }),
  );
  run("or-agent", ["queue", spec.log, spec.name]);
  return { started: spec.name };
};

// Why the builder cannot take a request now, or undefined: a turn it is in (the runner's, or one the
// person typed, from its prompt-submit hook until its end), a turn queued for it, or a resolution
// that holds it.
export const builderBusy = (ws: Workspace): string | undefined => {
  const dir = join(ws.root, "agents", "builder");
  if (existsSync(ws.holdBuilder)) return "a conflict resolution holds the builder";
  if (existsSync(join(dir, "turn-start"))) return "the builder is in a turn";
  const current = read(join(dir, "current"))?.trim();
  if (current && !existsSync(join(ws.runs, `${current}.exit`))) return "the builder is in a turn";
  if (run("or-agent", ["next", "builder"])) return "a turn is queued for the builder";
  return undefined;
};

const read = (path: string) => (existsSync(path) ? readFileSync(path, "utf8") : null);

export const taskState = (ws: Workspace, name: string): TaskState => {
  const out = join(ws.runs, name);
  const exit = read(`${out}.exit`);
  if (exit === null) return { done: false };
  const usage = taskUsage(out);
  const turn = read(`${out}.turn`);
  if (turn === null) {
    return {
      done: true,
      exit: Number(exit),
      tail: run("tail", ["-n", "60", `${out}.out`]),
      ...usage,
    };
  }
  const { agent, verdict } = JSON.parse(turn) as { agent: Agent; verdict?: string };
  const { session, last, ...turnUsage } = JSON.parse(read(`${out}.result.json`) ?? "{}") as {
    session?: string;
    last?: string;
  } & TurnUsage;
  const login = agent === "codex" ? read(loginFile(agent)) : null;
  return {
    done: true,
    exit: Number(exit),
    tail: last ?? "",
    ...(session ? { session } : {}),
    ...usage,
    ...turnUsage,
    ...(verdict ? { verdict: read(verdict) } : {}),
    ...(login ? { codexLogin: Buffer.from(login).toString("base64") } : {}),
  };
};
