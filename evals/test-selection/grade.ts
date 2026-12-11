// The test-selection eval's graders, as pure functions: a reference trial's test files against its
// scenario, and an agent trial's transcripts (Claude Code and Codex session logs) to the commands it
// ran, each classed by what it tests.

export type Scenario = {
  id: string;
  title: string;
  // Why these tests are the ones the change needs.
  why: string;
  // The patch for each code layout, in patches/; "" for none.
  patches: Record<string, string>;
  // The test files the change needs, relative to the repository; ignored when broad.
  expect: string[];
  // A change that reaches everything: any selection passes, and the count is reported.
  broad?: boolean;
  // Files that may run beyond the expected ones, such as an entry-point smoke test.
  allowExtra?: string[];
  // For a code layout where the change needs other tests, its own expect and allowExtra: what a
  // mutation of the changed code makes fail there.
  layouts?: Record<string, { expect: string[]; allowExtra?: string[]; why: string }>;
};

export const compareTests = (base: Scenario, ran: string[], layout?: string) => {
  const scenario = { ...base, ...(layout ? base.layouts?.[layout] : undefined) };
  if (scenario.broad) return { pass: true, missing: [] as string[], extra: [] as string[] };
  const ranSet = new Set(ran);
  const expected = new Set(scenario.expect);
  const allowed = new Set(scenario.allowExtra ?? []);
  const missing = scenario.expect.filter((file) => !ranSet.has(file)).sort();
  const extra = ran.filter((file) => !expected.has(file) && !allowed.has(file)).sort();
  return { pass: missing.length === 0 && extra.length === 0, missing, extra };
};

// ---- Transcripts ----

export type Command = {
  agent: "claude" | "codex";
  // The shell command as the agent wrote it.
  text: string;
  startMs: number;
  endMs?: number;
};

type Line = Record<string, unknown>;
const lines = (jsonl: string) =>
  jsonl
    .split("\n")
    .filter((line) => line.trim())
    .flatMap((line) => {
      try {
        return [JSON.parse(line) as Line];
      } catch {
        return [];
      }
    });
const ms = (line: Line) => Date.parse(String(line.timestamp ?? "")) || 0;

// Claude Code: each Bash tool_use, ended by the tool_result that answers it. A command that
// outlasts the tool's timeout moves to the background under a task ID; it ends at the last line
// that mentions the task, such as the agent waiting on its output, up to its completion notice.
export const claudeCommands = (jsonl: string): Command[] => {
  const commands = new Map<string, Command>();
  const background = new Map<string, Command>();
  for (const line of lines(jsonl)) {
    const text = JSON.stringify(line);
    for (const [task, command] of background) {
      if (!text.includes(task)) continue;
      command.endMs = ms(line);
      if (new RegExp(`<task-id>${task}</task-id>[\\s\\S]*<status>`).test(text)) {
        background.delete(task);
      }
    }
    const content = (line.message as { content?: unknown } | undefined)?.content;
    if (!Array.isArray(content)) continue;
    for (const part of content as Line[]) {
      if (line.type === "assistant" && part.type === "tool_use" && part.name === "Bash") {
        const command = String((part.input as { command?: unknown })?.command ?? "");
        commands.set(String(part.id), { agent: "claude", text: command, startMs: ms(line) });
      }
      if (line.type === "user" && part.type === "tool_result") {
        const command = commands.get(String(part.tool_use_id));
        if (!command) continue;
        command.endMs = ms(line);
        const moved = /moved to the background \(ID: (\w+)\)/.exec(JSON.stringify(part.content));
        if (moved) background.set(moved[1], command);
      }
    }
  }
  return [...commands.values()];
};

// The string literal at `at` in JavaScript code, a "…" or `…` string, and where it ends.
const literal = (code: string, at: number): [string, number] | undefined => {
  const quote = code[at];
  if (quote === '"') {
    for (let i = at + 1; i < code.length; i += 1) {
      if (code[i] === "\\") i += 1;
      else if (code[i] === '"') {
        try {
          return [JSON.parse(code.slice(at, i + 1)) as string, i + 1];
        } catch {
          return undefined;
        }
      }
    }
  }
  if (quote === "`") {
    let text = "";
    for (let i = at + 1; i < code.length; i += 1) {
      if (code[i] === "\\") {
        text += code[i + 1] ?? "";
        i += 1;
      } else if (code[i] === "`") return [text, i + 1];
      else text += code[i];
    }
  }
  return undefined;
};

// What one exec call's code does, in order: the shell commands it starts, and the running
// commands it polls. Codex writes the polls as it likes, such as a map over session IDs, so a
// call polls each open session whose ID its code names.
type CodexOp = { start: string } | { poll: number };
const codexOps = (code: string, open: Iterable<number>): CodexOp[] => {
  const ops: { at: number; op: CodexOp }[] = [];
  for (const match of code.matchAll(/exec_command\(\{\s*cmd\s*:\s*/g)) {
    const found = literal(code, match.index + match[0].length);
    if (found) ops.push({ at: match.index, op: { start: found[0] } });
  }
  if (code.includes("write_stdin")) {
    for (const session of open) {
      const at = code.search(new RegExp(`\\b${session}\\b`));
      if (at >= 0) ops.push({ at, op: { poll: session } });
    }
  }
  return ops.sort((x, y) => x.at - y.at).map(({ op }) => op);
};

// The results in an exec call's output, in order: a command that ended, or one still running
// in a session.
const codexChunks = (output: unknown) => {
  const text = JSON.stringify(output ?? "").replace(/\\+"/g, '"');
  return [...text.matchAll(/"wall_time_seconds":[\d.]+,"(session_id|exit_code)":(\d+)/g)].map(
    (match) => (match[1] === "exit_code" ? { ended: true } : { session: Number(match[2]) }),
  );
};

// Codex: each shell command an exec call starts. One that outlasts the call keeps running in a
// session the agent polls with write_stdin, directly or through a wait on the call's cell; it
// ends at the poll that answers with its exit code.
export const codexCommands = (jsonl: string): Command[] => {
  const commands: Command[] = [];
  // Each call's operations, with when the call that holds them began.
  type Call = { ops: CodexOp[]; startMs: number };
  const calls = new Map<string, Call>();
  const cells = new Map<string, Call>();
  const sessions = new Map<number, Command>();
  const settle = ({ ops, startMs }: Call, output: unknown, at: number) => {
    const chunks = codexChunks(output);
    ops.forEach((op, index) => {
      const chunk = chunks[index];
      if (!chunk) return;
      if ("start" in op) {
        const command: Command = { agent: "codex", text: op.start, startMs };
        commands.push(command);
        if ("session" in chunk) sessions.set(chunk.session!, command);
        else command.endMs = at;
      } else if ("ended" in chunk) {
        const command = sessions.get(op.poll);
        if (command) command.endMs = at;
        sessions.delete(op.poll);
      }
    });
  };
  for (const line of lines(jsonl)) {
    const payload = line.payload as Line | undefined;
    if (line.type !== "response_item" || !payload) continue;
    const callId = String(payload.call_id ?? "");
    if (payload.type === "custom_tool_call") {
      const ops = codexOps(String(payload.input ?? ""), sessions.keys());
      calls.set(callId, { ops, startMs: ms(line) });
    }
    if (payload.type === "function_call" && payload.name === "wait") {
      const cell = (/"cell_id"\s*:\s*"?(\w+)/.exec(String(payload.arguments ?? "")) ?? [])[1];
      if (cell && cells.has(cell)) calls.set(callId, cells.get(cell)!);
    }
    if (payload.type === "custom_tool_call_output" || payload.type === "function_call_output") {
      const call = calls.get(callId);
      if (!call) continue;
      const cell = /Script running with cell ID (\w+)/.exec(JSON.stringify(payload.output ?? ""));
      // Still running: its results come through a wait on the cell.
      if (cell) {
        cells.set(cell[1], call);
        continue;
      }
      settle(call, payload.output, ms(line));
    }
  }
  return commands;
};

// ---- Classing test commands ----

export type TestClass = "full" | "selective" | "targeted";

// Options of vitest that take a value, so the value is not read as a file filter.
const valued = new Set([
  "--dir",
  "--root",
  "-r",
  "--config",
  "-c",
  "--maxWorkers",
  "--reporter",
  "--outputFile",
  "-t",
  "--testNamePattern",
  "--project",
  "--changed",
  "--pool",
]);

// The simple commands in a shell script, each as its words: quotes respected and removed,
// heredoc bodies and comments dropped, split at ; & && || | and newlines.
export const shellCommands = (script: string): string[][] => {
  const commands: string[][] = [];
  let words: string[] = [];
  let word = "";
  let inWord = false;
  const heredocs: string[] = [];
  const endWord = () => {
    if (inWord) words.push(word);
    word = "";
    inWord = false;
  };
  const endCommand = () => {
    endWord();
    if (words.length) commands.push(words);
    words = [];
  };
  for (let i = 0; i < script.length; i += 1) {
    const char = script[i];
    if (char === "\n") {
      endCommand();
      // Skip each pending heredoc's body, up to its terminator line.
      while (heredocs.length) {
        const terminator = heredocs.shift()!;
        let next = script.indexOf("\n", i + 1);
        while (next !== -1 && script.slice(i + 1, next).trim() !== terminator) {
          i = next;
          next = script.indexOf("\n", i + 1);
        }
        i = next === -1 ? script.length : next;
      }
      continue;
    }
    if (char === "'" || char === '"') {
      const close = script.indexOf(char, i + 1);
      word += script.slice(i + 1, close === -1 ? script.length : close);
      inWord = true;
      i = close === -1 ? script.length : close;
      continue;
    }
    if (char === "\\") {
      word += script[i + 1] ?? "";
      inWord = true;
      i += 1;
      continue;
    }
    if (char === "#" && !inWord) {
      const next = script.indexOf("\n", i);
      i = (next === -1 ? script.length : next) - 1;
      continue;
    }
    if (char === "<" && script[i + 1] === "<" && script[i + 2] !== "<") {
      endWord();
      const heredoc = /^<<-?\s*(['"]?)([\w.-]+)\1/.exec(script.slice(i));
      if (heredoc) {
        heredocs.push(heredoc[2]);
        i += heredoc[0].length - 1;
        continue;
      }
    }
    if (char === ";" || char === "|" || char === "&" || char === "(" || char === ")") {
      endCommand();
      continue;
    }
    if (/\s/.test(char)) {
      endWord();
      continue;
    }
    word += char;
    inWord = true;
  }
  endCommand();
  return commands;
};

const classVitest = (args: string[]): TestClass => {
  let changed = false;
  const files: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const word = args[i];
    if (word === "run" || word === "related" || word === "list") continue;
    if (word.startsWith("--changed")) changed = true;
    if (word.startsWith("-") || word.startsWith(">") || /^\d?>/.test(word)) {
      if (valued.has(word)) i += 1;
      continue;
    }
    files.push(word);
  }
  if (files.length) return "targeted";
  return changed ? "selective" : "full";
};

// What one simple command tests: null when it runs no tests. With NX_BASE set, as in a run's
// sandbox, pnpm check and each project's tests run only what the change affects; an empty
// NX_BASE checks everything.
export const classWords = (all: string[]): TestClass | null => {
  let i = 0;
  let noBase = false;
  for (; i < all.length; i += 1) {
    if (all[i] === "NX_BASE=") noBase = true;
    if (/^\w+=/.test(all[i]) || all[i] === "env" || all[i] === "time") continue;
    if (all[i] === "timeout") {
      i += 1;
      continue;
    }
    break;
  }
  let words = all.slice(i);
  const base = (word?: string) => (word ?? "").split("/").at(-1) ?? "";
  // Runners that start the program named next.
  for (;;) {
    const [first, second] = words;
    if (base(first) === "npx" || base(first) === "pnpx") words = words.slice(1);
    else if (base(first) === "pnpm" && (second === "exec" || second === "dlx"))
      words = words.slice(2);
    else if (base(first) === "node" && second && !second.startsWith("-")) words = words.slice(1);
    else break;
  }
  const program = base(words[0]);
  const args = words.slice(1);
  if (program === "vitest" || program === "vitest.mjs") return classVitest(args);
  if (program === "ctrl" || words[0]?.endsWith("src/cli.ts")) {
    if (args[0] === "check") return args.includes("--all") ? "full" : "selective";
    if (args[0] === "test") return "targeted";
    return null;
  }
  if (program === "nx" || (program === "pnpm" && args[0] === "nx")) {
    const nx = program === "nx" ? args : args.slice(1);
    const tests = nx.some((word) => /(^|:)(test|check)$|^-t$/.test(word));
    if (!tests) return null;
    if (nx[0] === "run-many" || nx[0] === "affected") return noBase ? "full" : "selective";
    return noBase ? "full" : "selective";
  }
  if (program === "pnpm") {
    const script = args[0] === "run" ? args[1] : args[0];
    const rest = args.slice(args[0] === "run" ? 2 : 1).filter((word) => !word.startsWith("-"));
    if (script === "check") return noBase ? "full" : "selective";
    if (script === "vitest") return classVitest(args.slice(args[0] === "run" ? 2 : 1));
    if (script === "test") return rest.length ? "targeted" : "full";
  }
  return null;
};

export const classCommand = (script: string): TestClass | null => {
  const classes = shellCommands(script)
    .map(classWords)
    .filter((value): value is TestClass => value !== null);
  if (!classes.length) return null;
  return classes.includes("full")
    ? "full"
    : classes.includes("selective")
      ? "selective"
      : "targeted";
};

export type ClassedCommand = Command & { tests: TestClass; seconds?: number };

// Every test command in an agent's commands, with its class and how long it took.
export const testCommands = (commands: Command[]): ClassedCommand[] =>
  commands.flatMap((command) => {
    const tests = classCommand(command.text);
    if (!tests) return [];
    const seconds = command.endMs ? { seconds: (command.endMs - command.startMs) / 1000 } : {};
    return [{ ...command, tests, ...seconds }];
  });

// The test files a targeted command names.
export const namedTests = (command: string) =>
  shellCommands(command)
    .flat()
    .filter((word) => word.endsWith(".test.ts"))
    .map((word) => word.replace(/^\.\//, ""));
