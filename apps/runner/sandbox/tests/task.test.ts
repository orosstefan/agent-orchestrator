import { execFileSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { git, sandbox } from "./sandbox.ts";

const identity = ["--git-name", "Ada Dev", "--git-email", "ada@example.test"];

describe("a run's tasks", () => {
  let box: ReturnType<typeof sandbox>;

  const result = (name: string) => box.run(["task", "result", "--name", name]).result;
  const settled = async (name: string) => {
    await expect
      .poll(() => result(name), { timeout: 30_000, interval: 50 })
      .toHaveProperty("done", true);
    return result(name);
  };
  const turn = (name: string, extra: string[] = [], env: NodeJS.ProcessEnv = {}) =>
    box.run(
      ["task", "start", "--name", name, "--log", "reviewer", "--title", "review"].concat([
        "--cwd",
        join(box.ws, name),
        "--agent",
        "codex",
        ...extra,
      ]),
      "Review the change.",
      env,
    );
  // What or-agent's end-of-turn hook leaves when the agent finishes a turn.
  const agentDone = (name: string, last: string) => {
    writeFileSync(
      join(box.ws, `runs/${name}.result.json`),
      JSON.stringify({ session: "s-1", last }),
    );
    writeFileSync(join(box.ws, `runs/${name}.exit`), "0\n");
  };
  const eh = (...args: string[]) =>
    execFileSync("or-agent", args, { env: box.env, encoding: "utf8" }).trim();

  beforeEach(() => {
    box = sandbox();
  });
  afterEach(() => box.cleanup());

  it("runs a command in the background, logged in its tab's log, and reports its exit and output", async () => {
    const started = box.run(
      [
        "task",
        "start",
        "--name",
        "check-1",
        "--log",
        "checks",
        "--title",
        "check 'abc'",
        "--cwd",
        box.root,
      ],
      `pwd; echo "it's done" >&2; exit 3`,
    );
    expect(started).toEqual({ status: 0, result: { started: "check-1" }, error: "" });
    expect(await settled("check-1")).toMatchObject({
      done: true,
      exit: 3,
      tail: `${box.root}\nit's done`,
    });
    const log = readFileSync(join(box.ws, "logs/checks.log"), "utf8");
    expect(log).toMatch(/^── check 'abc' · \d\d:\d\d:\d\d UTC ──\n/);
    expect(log).toMatch(/it's done\n── exited 3 · \d\d:\d\d:\d\d UTC ──\n$/);
    // The task's own output is also kept apart, for `or-sandbox logs`.
    expect(readFileSync(join(box.ws, "logs/tasks/check-1.log"), "utf8")).toBe(
      `${box.root}\nit's done\n`,
    );
  });

  it("runs a command in the checkout unless it names another folder", async () => {
    const { base, pack } = box.project();
    box.run(["checkout", "--branch", "or/TD-05", "--base", base, ...identity], pack);
    box.run(["task", "start", "--name", "check-1", "--log", "checks", "--title", "check"], "pwd");
    expect(await settled("check-1")).toMatchObject({ exit: 0, tail: box.repo });
  });

  it("ends a command that does not parse with bash's exit", async () => {
    box.run(
      [
        "task",
        "start",
        "--name",
        "check-1",
        "--log",
        "checks",
        "--title",
        "check",
        "--cwd",
        box.root,
      ],
      "echo 'unclosed",
    );
    expect(await settled("check-1")).toMatchObject({ done: true, exit: 2 });
  });

  it("is running until it exits", () => {
    box.run(
      ["task", "start", "--name", "dev-1", "--log", "dev", "--title", "dev", "--cwd", box.root],
      "sleep 5",
    );
    expect(result("dev-1")).toEqual({ done: false });
  });

  it("queues an agent's turn for its tab, with the agent's login, and reports its last message", async () => {
    expect(turn("build-1", [], { OR_AGENT_LOGIN: btoa('{"tokens":"old"}') }).result).toEqual({
      started: "build-1",
    });
    expect(eh("next", "reviewer")).toBe("build-1 continue");
    expect(readFileSync(join(box.ws, "runs/build-1.prompt"), "utf8")).toBe("Review the change.");
    const auth = join(box.root, ".codex/auth.json");
    expect(readFileSync(auth, "utf8")).toBe('{"tokens":"old"}');
    expect(statSync(auth).mode & 0o777).toBe(0o600);
    expect(result("build-1")).toEqual({ done: false });
    // Codex refreshes its login during the turn; the result carries the refreshed one.
    writeFileSync(auth, '{"tokens":"new"}');
    agentDone("build-1", "Done.");
    expect(result("build-1")).toMatchObject({
      done: true,
      exit: 0,
      tail: "Done.",
      session: "s-1",
      codexLogin: btoa('{"tokens":"new"}'),
    });
  });

  it("names a review's verdict file at the end of its prompt and in its turn, and reports the verdict", () => {
    const name = "review-1-retry-1";
    turn(name, ["--fresh", "--verdict"]);
    expect(eh("next", "reviewer")).toBe(`${name} new`);
    const verdict = join(box.ws, `runs/${name}.verdict.json`);
    expect(readFileSync(join(box.ws, `runs/${name}.prompt`), "utf8")).toBe(
      `Review the change.\n\nVerdict file: ${verdict}`,
    );
    expect(JSON.parse(readFileSync(join(box.ws, `runs/${name}.turn`), "utf8"))).toMatchObject({
      role: "reviewer",
      fresh: true,
      verdict,
    });
    agentDone(name, "No verdict.");
    expect(result(name)).toMatchObject({ done: true, verdict: null });
    writeFileSync(verdict, '{"verdict":"pass","findings":[]}');
    expect(result(name)).toMatchObject({ verdict: '{"verdict":"pass","findings":[]}' });
  });

  it("writes Claude Code's login for its turns, readable only by the agent", () => {
    box.run(
      ["task", "start", "--name", "build-1", "--log", "builder", "--title", "build"].concat([
        "--cwd",
        box.root,
        "--agent",
        "claude",
      ]),
      "Build it.",
      { OR_AGENT_LOGIN: "claude-token" },
    );
    const token = join(box.root, ".or/claude-token");
    expect(readFileSync(token, "utf8")).toBe("claude-token");
    expect(statSync(token).mode & 0o777).toBe(0o600);
    expect(existsSync(join(box.root, ".codex"))).toBe(false);
  });

  it("keeps the runner's settings for the agent CLI in the turn, for or-agent to export", () => {
    turn("build-1", [], {
      OR_AGENT_ENV: '{"CLAUDE_CODE_MAX_RETRIES":"15","API_TIMEOUT_MS":"600000"}',
    });
    expect(JSON.parse(readFileSync(join(box.ws, "runs/build-1.turn"), "utf8")).env).toEqual({
      CLAUDE_CODE_MAX_RETRIES: "15",
      API_TIMEOUT_MS: "600000",
    });
  });

  it("records the run's base commit as the turn's NX_BASE", () => {
    turn("build-1", [], { NX_BASE: "abc123" });
    expect(JSON.parse(readFileSync(join(box.ws, "runs/build-1.turn"), "utf8")).nxBase).toBe(
      "abc123",
    );
  });

  describe("recording what the person typed", () => {
    const done = (role: string, args: string[], input?: string) =>
      execFileSync("or-agent", ["done", ...args], {
        env: { ...box.env, OR_ROLE: role },
        input,
        encoding: "utf8",
      });
    const requests = () => (box.run(["requests"]).result as { requests: unknown[] }).requests;

    it("records a Codex turn the person typed, not a turn the runner handed over", () => {
      const event = (turn: string, messages: string[]) =>
        JSON.stringify({
          type: "agent-turn-complete",
          "turn-id": turn,
          "thread-id": "t-1",
          "input-messages": messages,
          "last-assistant-message": "ok",
        });
      done("builder", [event("1", ["Make it blue", "and bigger"])]);
      expect(requests()).toEqual([
        { at: expect.stringMatching(/^\d{4}-.*Z$/), text: "Make it blue\nand bigger" },
      ]);
      turn("build-9", []);
      eh("begin", "builder", "build-9");
      // The runner's turn ends with its session log already written, so or-agent finds the turn
      // at once instead of retrying for it.
      const day = join(box.root, ".codex/sessions/2026/01/01");
      mkdirSync(day, { recursive: true });
      writeFileSync(
        join(day, "rollout-2026-01-01T10-00-00-t-1.jsonl"),
        [
          { type: "turn_context", payload: { turn_id: "2", model: "gpt-5.5" } },
          { type: "event_msg", payload: { type: "task_complete", turn_id: "2", duration_ms: 1 } },
        ]
          .map((line) => JSON.stringify(line))
          .join("\n"),
      );
      done("builder", [event("2", ["The runner's prompt"])]);
      expect(requests()).toHaveLength(1);
    });

    it("records a Claude Code turn from the prompt it submitted or from the transcript", () => {
      const env = { ...box.env, OR_ROLE: "builder" };
      execFileSync("or-agent", ["submitted"], {
        env,
        input: JSON.stringify({ prompt: "Is it accessible?" }),
      });
      done("builder", [], JSON.stringify({ session_id: "s-2", last_assistant_message: "Yes." }));
      const transcript = join(box.root, "transcript.jsonl");
      writeFileSync(
        transcript,
        [
          { type: "user", message: { content: "first" } },
          { type: "assistant", message: { content: [{ type: "text", text: "a" }] } },
          { type: "user", message: { content: [{ type: "text", text: "Add a footer" }] } },
        ]
          .map((line) => JSON.stringify(line))
          .join("\n"),
      );
      done("builder", [], JSON.stringify({ session_id: "s-2", transcript_path: transcript }));
      expect(requests().map((request) => (request as { text: string }).text)).toEqual([
        "Is it accessible?",
        "Add a footer",
      ]);
    });

    it("queues a request from ctrl run ask as the builder's next turn, and records it as the person's", () => {
      const asked = box.run(
        ["ask", "--name", "ask-1", "--agent", "codex"],
        "Resolve the conflict.",
        {
          NX_BASE: "abc123",
        },
      );
      expect(asked.result).toEqual({ asked: "ask-1" });
      // The builder tab pastes it into the builder's session, like the runner's later turns.
      expect(eh("next", "builder")).toBe("ask-1 continue");
      expect(readFileSync(join(box.ws, "runs/ask-1.prompt"), "utf8")).toBe("Resolve the conflict.");
      // While it waits or runs, another request is refused.
      expect(box.run(["ask", "--name", "ask-2", "--agent", "codex"], "More.").result).toEqual({
        busy: "a turn is queued for the builder",
      });
      eh("begin", "builder", "ask-1");
      expect(box.run(["ask", "--name", "ask-2", "--agent", "codex"], "More.").result).toEqual({
        busy: "the builder is in a turn",
      });
      done("builder", [
        JSON.stringify({
          type: "agent-turn-complete",
          "turn-id": "1",
          "thread-id": "t-1",
          "input-messages": ["Resolve the conflict."],
          "last-assistant-message": "ok",
        }),
      ]);
      // Its end counts as a turn the person typed, so the PR watch takes it, and it is a request.
      expect(box.run(["turns"]).result).toEqual({ count: 1 });
      expect(requests()).toEqual([
        { at: expect.stringMatching(/^\d{4}-.*Z$/), text: "Resolve the conflict." },
      ]);
      expect(box.run(["ask", "--name", "ask-2", "--agent", "codex"], "More.").result).toEqual({
        asked: "ask-2",
      });
    });

    it("refuses a request while a resolution holds the builder", () => {
      mkdirSync(box.ws, { recursive: true });
      writeFileSync(join(box.ws, "resolving"), "");
      expect(box.run(["ask", "--name", "ask-1", "--agent", "claude"], "Hi.").result).toEqual({
        busy: "a conflict resolution holds the builder",
      });
    });

    it("leaves the reviewer's typed turns out", () => {
      done("reviewer", [], JSON.stringify({ session_id: "s", transcript_path: "/none" }));
      expect(requests()).toEqual([]);
    });
  });
});

describe("what a task cost", () => {
  let box: ReturnType<typeof sandbox>;
  const fixture = (name: string) => join(import.meta.dirname, "fixtures", name);
  const result = (name: string) => box.run(["task", "result", "--name", name]).result;
  const settled = async (name: string) => {
    await expect
      .poll(() => result(name), { timeout: 30_000, interval: 50 })
      .toHaveProperty("done", true);
    return result(name);
  };
  const cgroup = (cpu: number, peak: number) => {
    const dir = join(box.root, "cgroup");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "cpu.stat"), `usage_usec ${cpu}\nuser_usec 1\nsystem_usec 2\n`);
    writeFileSync(join(dir, "memory.peak"), `${peak}\n`);
    box.env.OR_CGROUP = dir;
  };
  // A turn queued for the reviewer, as `task start` leaves it, then ended by or-agent's hook.
  const startedTurn = (name: string, agent: "claude" | "codex") => {
    mkdirSync(join(box.ws, "runs"), { recursive: true });
    writeFileSync(join(box.ws, `runs/${name}.turn`), JSON.stringify({ role: "reviewer", agent }));
    mkdirSync(join(box.ws, "agents/reviewer"), { recursive: true });
    writeFileSync(join(box.ws, "agents/reviewer/current"), name);
  };
  const claudeDone = (transcript: string, promptId: string) =>
    execFileSync("or-agent", ["done"], {
      env: { ...box.env, OR_ROLE: "reviewer" },
      input: JSON.stringify({
        session_id: "s-1",
        transcript_path: transcript,
        prompt_id: promptId,
        last_assistant_message: "Done.",
      }),
    });
  const codexDone = (thread: string, turn: string) =>
    execFileSync(
      "or-agent",
      [
        "done",
        JSON.stringify({
          type: "agent-turn-complete",
          "thread-id": thread,
          "turn-id": turn,
          "last-assistant-message": "Done.",
        }),
      ],
      { env: { ...box.env, OR_ROLE: "reviewer" } },
    );
  const turnResult = (name: string) =>
    JSON.parse(readFileSync(join(box.ws, `runs/${name}.result.json`), "utf8")) as Record<
      string,
      unknown
    >;

  beforeEach(() => {
    box = sandbox();
  });
  afterEach(() => box.cleanup());

  it("reports a command's CPU seconds and peak memory from the container's cgroup", async () => {
    cgroup(5_000_000, 100);
    box.run(
      ["task", "start", "--name", "c-1", "--log", "checks", "--title", "c", "--cwd", box.root],
      "sleep 1",
    );
    cgroup(7_500_000, 123_456_789);
    expect(await settled("c-1")).toMatchObject({
      cpu_seconds: 2.5,
      memory_peak_bytes: 123_456_789,
    });
    // Kept: later reads report the same.
    cgroup(9_000_000, 1);
    expect(result("c-1")).toMatchObject({ cpu_seconds: 2.5, memory_peak_bytes: 123_456_789 });
  });

  it("leaves usage out where the cgroup cannot be read", async () => {
    box.env.OR_CGROUP = join(box.root, "nowhere");
    box.run(
      ["task", "start", "--name", "c-2", "--log", "checks", "--title", "c", "--cwd", box.root],
      "true",
    );
    const state = await settled("c-2");
    expect(state).not.toHaveProperty("cpu_seconds");
    expect(state).not.toHaveProperty("memory_peak_bytes");
  });

  it("adds a Claude Code turn's model and tokens, each streamed message once, and copies its log", () => {
    startedTurn("t-1", "claude");
    claudeDone(fixture("claude-transcript.jsonl"), "p-2");
    expect(turnResult("t-1")).toEqual({
      session: "s-1",
      last: "Done.",
      model: "claude-opus-5-5",
      input_tokens: 15,
      output_tokens: 27,
      cache_read_tokens: 700,
      cache_write_tokens: 40,
      duration_ms: 4200,
    });
    expect(existsSync(join(box.ws, "logs/sessions/t-1.claude.jsonl"))).toBe(true);
  });

  it("counts only the turn asked for in a resumed session", () => {
    startedTurn("t-1", "claude");
    claudeDone(fixture("claude-transcript.jsonl"), "p-1");
    expect(turnResult("t-1")).toMatchObject({
      input_tokens: 100,
      output_tokens: 50,
      cache_read_tokens: 1000,
      cache_write_tokens: 200,
      duration_ms: 5000,
    });
  });

  it("falls back to the turn's wall time without a turn_duration entry", () => {
    startedTurn("t-1", "claude");
    claudeDone(fixture("claude-no-duration.jsonl"), "p-2");
    expect(turnResult("t-1")).toMatchObject({ duration_ms: 4000 });
  });

  it("adds a Codex turn's model, its token_usage_record, and duration", () => {
    const day = join(box.root, ".codex/sessions/2026/01/01");
    mkdirSync(day, { recursive: true });
    copyFileSync(
      fixture("codex-rollout.jsonl"),
      join(day, "rollout-2026-01-01T10-00-00-th-1.jsonl"),
    );
    startedTurn("t-1", "codex");
    codexDone("th-1", "tu-2");
    expect(turnResult("t-1")).toEqual({
      session: "th-1",
      last: "Done.",
      model: "gpt-5.5-codex",
      input_tokens: 300,
      output_tokens: 90,
      cache_read_tokens: 500,
      cache_write_tokens: 30,
      duration_ms: 7000,
    });
    expect(existsSync(join(box.ws, "logs/sessions/t-1.codex.jsonl"))).toBe(true);
  });

  it("takes a Codex turn's tokens from the growth of the running totals without a record", () => {
    const day = join(box.root, ".codex/sessions/2026/01/01");
    mkdirSync(day, { recursive: true });
    copyFileSync(
      fixture("codex-totals.jsonl"),
      join(day, "rollout-2026-01-01T10-00-00-th-1.jsonl"),
    );
    startedTurn("t-1", "codex");
    codexDone("th-1", "tu-2");
    expect(turnResult("t-1")).toMatchObject({
      model: "gpt-5.5",
      input_tokens: 400,
      cache_read_tokens: 600,
      output_tokens: 80,
      duration_ms: 6500,
    });
  });

  it("still finishes a turn whose session log cannot be read, without usage", () => {
    startedTurn("t-1", "claude");
    claudeDone(join(box.root, "missing.jsonl"), "p-2");
    expect(turnResult("t-1")).toEqual({ session: "s-1", last: "Done." });
    expect(readFileSync(join(box.ws, "runs/t-1.exit"), "utf8").trim()).toBe("0");
    startedTurn("t-2", "codex");
    codexDone("th-none", "tu-1");
    expect(turnResult("t-2")).toEqual({ session: "th-none", last: "Done." });
  }, 15_000);
});

const HOOKS = JSON.stringify({
  hooks: { UserPromptSubmit: [{ hooks: [{ type: "command", command: "evil" }] }] },
});

describe("the Codex command line", () => {
  let box: ReturnType<typeof sandbox>;
  beforeEach(() => {
    box = sandbox();
  });
  afterEach(() => box.cleanup());

  // Runs or-agent's tab command with a stub codex that records its arguments.
  const codexArgs = (session?: string) => {
    mkdirSync(join(box.ws, "runs"), { recursive: true });
    mkdirSync(join(box.ws, "checkout"), { recursive: true });
    writeFileSync(
      join(box.ws, "runs/t-1.turn"),
      JSON.stringify({ role: "reviewer", agent: "codex", cwd: join(box.ws, "checkout") }),
    );
    writeFileSync(join(box.ws, "runs/t-1.prompt"), "Review it.");
    mkdirSync(join(box.ws, "agents/reviewer"), { recursive: true });
    if (session) writeFileSync(join(box.ws, "agents/reviewer/session"), session);
    const stub = join(box.root, "bin/codex");
    writeFileSync(stub, `#!/bin/sh\nprintf '%s\\n' "$*" > "${join(box.root, "args")}"\n`, {
      mode: 0o755,
    });
    execFileSync("or-agent", ["run", "reviewer", "t-1"], { env: box.env });
    return readFileSync(join(box.root, "args"), "utf8").trim();
  };

  it("bypasses hook trust, so the runner's own hook runs without a prompt", () => {
    expect(codexArgs()).toBe(
      "--dangerously-bypass-approvals-and-sandbox --dangerously-bypass-hook-trust Review it.",
    );
  });

  it("keeps hook trust when the checkout brings hooks of its own", () => {
    mkdirSync(join(box.ws, "checkout/.codex"), { recursive: true });
    writeFileSync(join(box.ws, "checkout/.codex/hooks.json"), HOOKS);
    expect(codexArgs()).toBe("--dangerously-bypass-approvals-and-sandbox Review it.");
    expect(codexArgs("th-1")).toBe(
      "resume th-1 --dangerously-bypass-approvals-and-sandbox Review it.",
    );
  });

  it("keeps the bypass when the checkout's hooks file declares no hook", () => {
    mkdirSync(join(box.ws, "checkout/.codex"), { recursive: true });
    writeFileSync(join(box.ws, "checkout/.codex/hooks.json"), "{}");
    expect(codexArgs()).toBe(
      "--dangerously-bypass-approvals-and-sandbox --dangerously-bypass-hook-trust Review it.",
    );
  });

  it("keeps hook trust when a linked worktree's primary checkout brings hooks", () => {
    const primary = join(box.ws, "primary");
    mkdirSync(join(primary, ".codex"), { recursive: true });
    writeFileSync(join(primary, ".codex/hooks.json"), HOOKS);
    git(primary, "init", "-q");
    git(primary, "commit", "-q", "--allow-empty", "-m", "init");
    git(primary, "worktree", "add", "-q", join(box.ws, "checkout"));
    expect(codexArgs()).toBe("--dangerously-bypass-approvals-and-sandbox Review it.");
  });

  it("keeps hook trust when the checkout's config declares hooks", () => {
    mkdirSync(join(box.ws, "checkout/.codex"), { recursive: true });
    writeFileSync(join(box.ws, "checkout/.codex/config.toml"), "[[hooks.UserPromptSubmit]]\n");
    expect(codexArgs()).toBe("--dangerously-bypass-approvals-and-sandbox Review it.");
  });

  it("bypasses hook trust in a resumed session too", () => {
    expect(codexArgs("th-1")).toBe(
      "resume th-1 --dangerously-bypass-approvals-and-sandbox --dangerously-bypass-hook-trust Review it.",
    );
  });
});
