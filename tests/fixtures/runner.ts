// The runner seam: a fake runner API on each run's socket, answering from routes the tests add
// to, and recording each request.
import { afterAll, beforeAll, beforeEach } from "vitest";
import { fakeRunner } from "../fakes.ts";
import type { World } from "./world.ts";

type Routes = Parameters<typeof fakeRunner>[0];

export const runner = <W extends World>(w: W) => {
  const t = Object.assign(w, {
    runner: undefined as unknown as Awaited<ReturnType<typeof fakeRunner>>,
    // The runner's routes; tests add their own runs.
    routes: {} as Routes,
    // Whether the runner creates a submitted run, or answers that it exists.
    created: "new" as "new" | "exists",
    // The runs submitted to the runner.
    posted: () => t.runner.requests.filter((r) => r.method === "POST" && r.path === "/runs"),
  });

  beforeAll(async () => {
    t.routes = {
      "POST /runs": (request) => {
        const runId = (request.body as { runId: string }).runId;
        return t.created === "new" ? [201, { runId }] : [409, { error: "exists", runId }];
      },
      "GET /health": [200, { ok: true }],
      "GET /runs/todo-app-run": [200, { container: "workerd-runner-Run-abc", status: "pr_open" }],
      "POST /runs/todo-app-run/close": [200, { destroyed: true }],
      "POST /runs/todo-app-run/finish": [200, { destroyed: true }],
      "GET /codex-login": [200, { changed: true, login: "bmV3LWxvZ2lu" }],
    };
    t.runner = await fakeRunner(t.routes, t.runnerDir);
  });

  afterAll(async () => {
    await t.runner?.close();
  });

  beforeEach(async () => {
    t.runner.requests.length = 0;
    t.created = "new";
    await t.runner.serve();
  });

  return t;
};
