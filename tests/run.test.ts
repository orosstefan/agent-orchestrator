import { beforeAll, describe, expect, it } from "vitest";
import { run } from "../src/commands/run.ts";
import { calls } from "./fakes.ts";
import { runnerFixture } from "./runner-fixture.ts";

// ctrl run answers a run's open prompt, and follows a run, on this host or another.
describe("ctrl run", { timeout: 60_000 }, () => {
  const t = runnerFixture({ run });
  // remote-host runs the ctrl of the run's runtime.
  beforeAll(() => t.installRuntime("todo-app-tab"));
  const { bd, ctrl, draft, issue } = t;

  // A run's view as the runner gives it, waiting at `prompt` unless it is null.
  const view = (
    runId: string,
    issue: string,
    prompt: object | null,
    status = "awaiting_decision",
  ) => ({
    runId,
    project: "todo-app",
    issue,
    title: "Record completion time",
    git: { name: "Ada Dev", email: "ada@example.test" },
    builder: "claude",
    reviewer: "codex",
    resolver: "claude",
    status,
    events: [{ seq: 4, at: "2026-12-01T18:00:04.000Z", status, message: `At ${status}` }],
    prompt,
    canFinish: false,
    container: "workerd-runner-Run-abc",
    viewer: null,
  });
  const decision = {
    gate: 4,
    kind: "decision",
    answers: [
      { verb: "retry", text: "required" },
      { verb: "abandon", effect: "ends the run without a PR" },
    ],
  };
  const answers = () =>
    t.runner.requests.filter((r) => r.method === "POST" && r.path.endsWith("/answers"));

  it("answers the run's open prompt", async () => {
    t.routes["GET /runs/todo-app-tab"] = [200, view("todo-app-tab", "TD-01", decision)];
    t.routes["POST /runs/todo-app-tab/answers"] = [200, { sent: "decision" }];
    await t.runner.serve();
    const result = await ctrl([
      "run",
      "answer",
      "todo-app-tab",
      "retry",
      "Use",
      "the",
      "date",
      "helper.",
    ]);
    expect(result.status, result.stderr).toBe(0);
    expect(answers().map((r) => r.body)).toEqual([
      { gate: 4, verb: "retry", text: "Use the date helper." },
    ]);
    expect(JSON.parse(result.stdout)).toEqual({ runId: "todo-app-tab", gate: 4, verb: "retry" });
  });

  it("reaches a run on another host over SSH", async () => {
    t.routes["GET /runs/todo-app-tab"] = [200, view("todo-app-tab", "TD-01", decision)];
    t.routes["POST /runs/todo-app-tab/answers"] = [200, { sent: "decision" }];
    await t.runner.serve();
    const result = await ctrl([
      "run",
      "answer",
      "todo-app-tab",
      "abandon",
      "--host",
      "remote-host",
    ]);
    expect(result.status, result.stderr).toBe(0);
    expect(calls(t.bin)).toContainEqual(
      expect.stringMatching(
        /^ssh -o BatchMode=yes remote-host sh -c .*\/runtime\/bin\/ctrl.* sh 'run' 'answer' 'todo-app-tab' 'abandon' '--host' 'local'$/,
      ),
    );
    expect(answers().map((r) => r.body)).toEqual([{ gate: 4, verb: "abandon" }]);
  });

  it("refuses an answer the prompt does not take, or when nothing waits", async () => {
    await t.runner.serve();
    t.routes["GET /runs/todo-app-tab"] = [200, view("todo-app-tab", "TD-01", decision)];
    const refused = await ctrl(["run", "answer", "todo-app-tab", "accept"]);
    expect(refused.status).toBe(1);
    expect(refused.stderr).toBe("ctrl: accept is not an answer here. Answer retry or abandon.\n");
    t.routes["GET /runs/todo-app-tab"] = [200, view("todo-app-tab", "TD-01", null, "building")];
    const idle = await ctrl(["run", "answer", "todo-app-tab", "retry", "x"]);
    expect(idle.stderr).toBe("ctrl: The run is not waiting for an answer.\n");
    expect(answers()).toEqual([]);
  });

  it("answers finish with the close command, and closes nothing", async () => {
    const id = await draft({ title: "Finished from the run tab" });
    bd(["update", id, "--set-metadata=run_id=todo-app-run", "--set-metadata=run_host=local"]);
    const merged = view(
      "todo-app-run",
      id,
      { gate: 4, kind: "pr", answers: [{ verb: "finish" }] },
      "pr_merged",
    );
    const before = t.routes["GET /runs/todo-app-run"];
    t.routes["GET /runs/todo-app-run"] = [200, merged];
    await t.runner.serve();
    const result = await ctrl(["run", "answer", "todo-app-run", "finish"]);
    t.routes["GET /runs/todo-app-run"] = before;
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toBe(`PR merged. Close ${id} from the Mac: ctrl close todo-app ${id}\n`);
    expect(t.runner.requests.map((r) => `${r.method} ${r.path}`)).not.toContain(
      "POST /runs/todo-app-run/finish",
    );
    expect(issue(id).status).toBe("open");
  });

  it("finds the host of a run that is not on this machine from its issue", async () => {
    const id = await draft({ title: "Running elsewhere" });
    bd([
      "update",
      id,
      "--set-metadata=run_id=todo-app-away",
      "--set-metadata=run_host=remote-host",
    ]);
    await ctrl(["run", "answer", "todo-app-away", "abandon"]);
    expect(calls(t.bin)).toContainEqual(
      expect.stringMatching(
        /^ssh -o BatchMode=yes remote-host sh -c .* sh 'run' 'answer' 'todo-app-away' 'abandon' '--host' 'local'$/,
      ),
    );
  });

  it("refuses a run that is neither on this machine nor named by an issue", async () => {
    const result = await ctrl(["run", "answer", "todo-app-nowhere", "abandon"]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(
      "Run todo-app-nowhere is not on this machine, and no issue here names it.",
    );
  });

  it("asks the builder for a change at the PR prompt, and says why when the runner refuses", async () => {
    const pr = { gate: 6, kind: "pr", answers: [{ verb: "finish" }] };
    t.routes["GET /runs/todo-app-tab"] = [200, view("todo-app-tab", "TD-01", pr, "pr_open")];
    t.routes["POST /runs/todo-app-tab/ask"] = [200, { asked: "ask-1" }];
    await t.runner.serve();
    const asked = await ctrl(["run", "ask", "todo-app-tab", "Resolve", "the", "conflict."]);
    expect(asked.status, asked.stderr).toBe(0);
    expect(JSON.parse(asked.stdout)).toEqual({
      runId: "todo-app-tab",
      request: "Resolve the conflict.",
    });
    expect(
      t.runner.requests.filter((r) => r.path === "/runs/todo-app-tab/ask").map((r) => r.body),
    ).toEqual([{ text: "Resolve the conflict." }]);
    // The runner checks the run is at its PR prompt, and refuses with its status otherwise.
    t.routes["POST /runs/todo-app-tab/ask"] = [
      409,
      { error: "TD-01 is building; ask again when it reaches the PR prompt." },
    ];
    await t.runner.serve();
    const refused = await ctrl(["run", "ask", "todo-app-tab", "More."]);
    expect(refused.status).toBe(1);
    expect(refused.stderr).toBe(
      "ctrl: TD-01 is building; ask again when it reaches the PR prompt.\n",
    );
  });

  it("asks a run on another host there", async () => {
    await ctrl(["run", "ask", "todo-app-tab", "Fix", "it.", "--host", "remote-host"]);
    expect(calls(t.bin)).toContainEqual(
      expect.stringMatching(
        /^ssh -o BatchMode=yes remote-host sh -c .*\/runtime\/bin\/ctrl.* sh 'run' 'ask' 'todo-app-tab' 'Fix' 'it\.' '--host' 'local'$/,
      ),
    );
  });

  it("follows a run in the run tab until it ends", async () => {
    t.routes["GET /runs/todo-app-ended"] = [200, view("todo-app-ended", "TD-01", null, "closed")];
    await t.runner.serve();
    const result = await ctrl(["run", "follow", "todo-app-ended"]);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toBe(
      "Run todo-app-ended\n18:00:04  closed              At closed\nRun ended: closed.\n",
    );
  });
});
