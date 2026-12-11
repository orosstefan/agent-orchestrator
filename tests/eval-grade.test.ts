import { describe, expect, it } from "vitest";
import {
  claudeCommands,
  classCommand,
  codexCommands,
  compareTests,
  namedTests,
  testCommands,
} from "../evals/test-selection/grade.ts";

// The test-selection eval's graders: what a trial's commands test, from the agents' session logs.
describe("the test-selection graders", () => {
  it.each([
    ["pnpm check", "selective"],
    ["cd /workspace/repo && pnpm check 2>&1 | tail -30", "selective"],
    ["NX_BASE= pnpm check", "full"],
    ["pnpm exec nx affected -t test", "selective"],
    ["pnpm nx run-many -t test", "selective"],
    ["NX_BASE= pnpm nx run-many -t test", "full"],
    ["NX_PARALLEL=1 pnpm check --output-style=static", "selective"],
    ["pnpm exec node src/cli.ts test src/close.ts tests/close.test.ts", "targeted"],
    ["npx vitest run tests/runs.test.ts 2>&1 | tail -25", "targeted"],
    // Mentions of vitest that run nothing: a test file's source, a search, a process list.
    [
      "cat > tests/runs.test.ts <<'E'\nimport { it } from \"vitest\";\npnpm check\nE\ngit status",
      null,
    ],
    ["ps -eo pid,args | rg 'vitest|nx|pnpm check' | cut -c1-200", null],
    ["rg -n 'vitest --changed' --glob '*json'", null],
    ["cat project.json; ps -eo args | rg 'vitest|nx'", null],
    ["pnpm vitest run", "full"],
    ["npx vitest run --dir tests", "full"],
    ["pnpm exec vitest run --dir tests --maxWorkers 2", "full"],
    ["pnpm exec vitest run tests/close.test.ts", "targeted"],
    ["pnpm exec vitest related --run src/close.ts", "targeted"],
    ["vitest run --changed HEAD~1", "selective"],
    ["pnpm test src/close.ts", "targeted"],
    ["ctrl test tests/close.test.ts", "targeted"],
    ["ctrl check", "selective"],
    ["ctrl check --all", "full"],
    ["git diff --stat", null],
    ["cat src/close.ts", null],
  ])("classes %j as %s", (command, expected) => {
    expect(classCommand(command)).toBe(expected);
  });

  it("reads Claude Code's Bash calls with their durations, and classes the test ones", () => {
    const jsonl = [
      {
        type: "assistant",
        timestamp: "2026-12-07T20:25:00.000Z",
        message: {
          content: [{ type: "tool_use", id: "a", name: "Bash", input: { command: "git status" } }],
        },
      },
      {
        type: "user",
        timestamp: "2026-12-07T20:25:01.000Z",
        message: { content: [{ type: "tool_result", tool_use_id: "a" }] },
      },
      {
        type: "assistant",
        timestamp: "2026-12-07T20:26:00.000Z",
        message: {
          content: [
            { type: "tool_use", id: "b", name: "Bash", input: { command: "git diff; pnpm check" } },
          ],
        },
      },
      {
        type: "user",
        timestamp: "2026-12-07T20:29:00.000Z",
        message: { content: [{ type: "tool_result", tool_use_id: "b" }] },
      },
    ]
      .map((line) => JSON.stringify(line))
      .join("\n");
    const commands = claudeCommands(jsonl);
    expect(commands.map((command) => command.text)).toEqual(["git status", "git diff; pnpm check"]);
    expect(testCommands(commands)).toMatchObject([
      { agent: "claude", tests: "selective", seconds: 180 },
    ]);
  });

  it("times a Claude command moved to the background until its task completes", () => {
    const at = (second: number) => new Date(Date.UTC(2026, 11, 7, 20, 0, second)).toISOString();
    const use = (id: string, second: number, command: string) => ({
      type: "assistant",
      timestamp: at(second),
      message: { content: [{ type: "tool_use", id, name: "Bash", input: { command } }] },
    });
    const result = (id: string, second: number, content: string) => ({
      type: "user",
      timestamp: at(second),
      message: { content: [{ type: "tool_result", tool_use_id: id, content }] },
    });
    const jsonl = [
      use("a", 0, "pnpm check 2>&1 | tail -20"),
      result(
        "a",
        120,
        "Command did not complete within its 120s timeout and was moved to the background (ID: bg1).",
      ),
      use(
        "b",
        125,
        "while pgrep -f 'pnpm check'; do sleep 10; done; tail -25 /tmp/tasks/bg1.output",
      ),
      result("b", 300, "done"),
      {
        type: "user",
        timestamp: at(301),
        message: { content: "<task-id>bg1</task-id>\n<status>completed</status>" },
      },
      use("c", 400, "cat /tmp/tasks/bg1.output"),
      result("c", 401, "ok"),
    ]
      .map((line) => JSON.stringify(line))
      .join("\n");
    expect(testCommands(claudeCommands(jsonl))).toMatchObject([
      { text: "pnpm check 2>&1 | tail -20", tests: "selective", seconds: 301 },
    ]);
  });

  it("finds the sessions a Codex call polls by the IDs its code names", () => {
    const at = (second: number) => new Date(Date.UTC(2026, 11, 7, 20, 0, second)).toISOString();
    const item = (second: number, payload: object) =>
      JSON.stringify({ type: "response_item", timestamp: at(second), payload });
    const chunk = (field: string, value: number) =>
      JSON.stringify({ chunk_id: "c", wall_time_seconds: 1.0, [field]: value });
    const jsonl = [
      item(0, {
        type: "custom_tool_call",
        call_id: "1",
        input:
          'await Promise.all([tools.exec_command({cmd:"pnpm check"}), tools.exec_command({cmd:"ctrl test tests/a.test.ts"})])',
      }),
      item(1, {
        type: "custom_tool_call_output",
        call_id: "1",
        output: chunk("session_id", 5) + chunk("session_id", 6),
      }),
      item(10, {
        type: "custom_tool_call",
        call_id: "2",
        input:
          "await Promise.all([6,5].map(async id=>text({id,...await tools.write_stdin({session_id:id})})))",
      }),
      item(40, {
        type: "custom_tool_call_output",
        call_id: "2",
        output: chunk("exit_code", 0) + chunk("exit_code", 1),
      }),
    ].join("\n");
    expect(testCommands(codexCommands(jsonl))).toMatchObject([
      { text: "pnpm check", seconds: 40 },
      { text: "ctrl test tests/a.test.ts", seconds: 40 },
    ]);
  });

  it("reads Codex's exec calls, timing a command it polls until it exits", () => {
    const at = (second: number) => new Date(Date.UTC(2026, 11, 7, 20, 0, second)).toISOString();
    const item = (second: number, payload: object) =>
      JSON.stringify({ type: "response_item", timestamp: at(second), payload });
    const exec = (id: string, second: number, input: string) =>
      item(second, { type: "custom_tool_call", call_id: id, name: "exec", input });
    const output = (id: string, second: number, chunks: string, type = "custom_tool_call_output") =>
      item(second, { type, call_id: id, output: [{ type: "input_text", text: chunks }] });
    const chunk = (field: string, value: number) =>
      JSON.stringify({ chunk_id: "c", wall_time_seconds: 1.0, [field]: value, output: "" });
    const jsonl = [
      exec("1", 0, 'text(await tools.exec_command({cmd:"git status"}))'),
      output("1", 1, chunk("exit_code", 0)),
      // A check that outlasts its call, polled twice: once directly, once through a cell.
      exec("2", 10, 'text(await tools.exec_command({cmd:"pnpm check",yield_time_ms:1000}))'),
      output("2", 11, chunk("session_id", 7)),
      exec("3", 20, 'text(await tools.write_stdin({session_id:7,chars:""}))'),
      output("3", 50, chunk("session_id", 7)),
      exec("4", 60, 'text(await tools.write_stdin({session_id:7,chars:""}))'),
      output("4", 61, "Script running with cell ID 9"),
      item(62, { type: "function_call", call_id: "5", name: "wait", arguments: '{"cell_id":"9"}' }),
      output("5", 130, chunk("exit_code", 1), "function_call_output"),
      // Its source mentions vitest, but nothing runs a test.
      exec(
        "6",
        140,
        "text(await tools.exec_command({cmd:`cat > a.test.ts <<'E'\nimport \"vitest\";\nE`}))",
      ),
      output("6", 141, chunk("exit_code", 0)),
    ].join("\n");
    const commands = codexCommands(jsonl);
    expect(commands.map((command) => command.text)).toEqual([
      "git status",
      "pnpm check",
      "cat > a.test.ts <<'E'\nimport \"vitest\";\nE",
    ]);
    expect(testCommands(commands)).toMatchObject([
      { agent: "codex", text: "pnpm check", tests: "selective", seconds: 120 },
    ]);
  });

  it("names the test files a targeted command runs", () => {
    expect(namedTests("pnpm exec vitest run ./tests/close.test.ts tests/run.test.ts")).toEqual([
      "tests/close.test.ts",
      "tests/run.test.ts",
    ]);
  });

  it("compares a reference trial with its scenario, and passes any broad selection", () => {
    const scenario = {
      id: "s",
      title: "",
      why: "",
      patches: {},
      expect: ["tests/a.test.ts", "tests/b.test.ts"],
      allowExtra: ["tests/cli.test.ts"],
    };
    expect(
      compareTests(scenario, ["tests/a.test.ts", "tests/cli.test.ts", "tests/c.test.ts"]),
    ).toEqual({
      pass: false,
      missing: ["tests/b.test.ts"],
      extra: ["tests/c.test.ts"],
    });
    expect(compareTests(scenario, ["tests/b.test.ts", "tests/a.test.ts"]).pass).toBe(true);
    expect(compareTests({ ...scenario, broad: true }, ["tests/z.test.ts"]).pass).toBe(true);
    const layouts = { commands: { expect: ["tests/b.test.ts"], why: "" } };
    expect(compareTests({ ...scenario, layouts }, ["tests/b.test.ts"], "commands").pass).toBe(true);
    expect(compareTests({ ...scenario, layouts }, ["tests/b.test.ts"], "cli").pass).toBe(false);
  });
});
