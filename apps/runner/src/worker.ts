// The runner: one Worker on standalone workerd, one per run. ctrl and the Herdr tabs on the same
// host call its API on the run's api.sock. Its second socket, viewer.sock, serves only the run's
// viewer, which the host's preview gateway publishes. workerd marks each request with the socket it came in on
// (x-or-socket, replacing any such header a client sends). It uses only the plain Workers API.
import { parseSubmission, runIdPattern, type CloseResult } from "@orchestrator/run-protocol";
import type { Env } from "./env.ts";
import { latestCodexLogin } from "./run.ts";

export { Run } from "./run.ts";
export { RunWorkflow } from "./workflow.ts";

const json = (value: unknown, status = 200) => Response.json(value, { status });

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    // A run's view-only browser: /view/<run id>/<token>/…, on either socket.
    const viewer = /^\/view\/([a-z0-9-]+)\/([0-9a-f]{32})(?:\/(.*))?$/.exec(url.pathname);
    if (viewer && runIdPattern.test(viewer[1])) {
      if (viewer[3] === undefined) {
        return new Response(null, { status: 301, headers: { location: `${url.pathname}/` } });
      }
      return env.RUN.getByName(viewer[1]).fetch(request);
    }
    // The device preview socket: workerd names the run in x-or-run and replaces any such header.
    if (request.headers.get("x-or-socket") === "preview") {
      const runId = request.headers.get("x-or-run") ?? "";
      if (!runIdPattern.test(runId)) return new Response("Not found.\n", { status: 404 });
      return env.RUN.getByName(runId).fetch(request);
    }
    if (request.headers.get("x-or-socket") !== "local")
      return new Response("Not found.\n", { status: 404 });
    const parts = url.pathname.split("/").filter(Boolean);
    const route = `${request.method} /${parts[0] ?? ""}${parts.length > 2 ? `/:id/${parts[2]}` : parts.length === 2 ? "/:id" : ""}`;
    const id = parts[1] ?? "";
    if (id && !runIdPattern.test(id)) return json({ error: "bad run id" }, 400);
    try {
      switch (route) {
        case "GET /health":
          return json({ ok: true });
        case "POST /runs": {
          let submission: ReturnType<typeof parseSubmission>;
          try {
            submission = parseSubmission(await request.json());
          } catch (error) {
            return json({ error: (error as Error).message }, 400);
          }
          const { job, pack } = submission;
          if (!(await env.RUN.getByName(job.runId).init(job, pack))) {
            return json({ error: `Run ${job.runId} already exists.`, runId: job.runId }, 409);
          }
          await env.RUN_WORKFLOW.create({ id: job.runId, params: job });
          return json({ runId: job.runId }, 201);
        }
        case "GET /runs/:id": {
          const view = await env.RUN.getByName(id).view(Number(url.searchParams.get("after") ?? 0));
          return view ? json(view) : json({ error: `No run ${id}.` }, 404);
        }
        case "GET /runs/:id/spans": {
          const spans = await env.RUN.getByName(id).spans();
          return spans === null
            ? json({ error: `No run ${id}.` }, 404)
            : new Response(spans, { headers: { "content-type": "application/json" } });
        }
        case "GET /runs/:id/logs": {
          const run = env.RUN.getByName(id);
          if (!(await run.view())) return json({ error: `No run ${id}.` }, 404);
          // The tar of the sandbox's /workspace/logs/, in base64 for the JSON the runner API speaks.
          return json({ tar: await run.logs() });
        }
        case "POST /runs/:id/answers": {
          let answer: unknown;
          try {
            answer = await request.json();
          } catch {
            answer = null;
          }
          const run = env.RUN.getByName(id);
          if (!(await run.view())) return json({ error: `No run ${id}.` }, 404);
          const checked = await run.answer(answer);
          if ("refusal" in checked) return json({ error: checked.refusal }, checked.status);
          if ("finish" in checked) {
            return json(
              { error: "Finish with ctrl close, which verifies the merge and removes the run." },
              400,
            );
          }
          const { gate } = answer as { gate: number };
          if ("resolve" in checked) {
            // Not a workflow event: the PR watch, which waits for the PR, ends with it.
            try {
              await run.requestResolve();
            } catch (error) {
              await run.releaseAnswer(gate);
              throw error;
            }
            return json({ sent: "resolve" });
          }
          try {
            const instance = await env.RUN_WORKFLOW.get(id);
            await instance.sendEvent(checked.event);
          } catch (error) {
            await run.releaseAnswer(gate);
            throw error;
          }
          return json({ sent: checked.event.type });
        }
        case "POST /runs/:id/ask": {
          let body: unknown;
          try {
            body = await request.json();
          } catch {
            body = null;
          }
          const text = (body as { text?: unknown } | null)?.text;
          if (typeof text !== "string") return json({ error: "The request needs text." }, 400);
          const run = env.RUN.getByName(id);
          if (!(await run.view())) return json({ error: `No run ${id}.` }, 404);
          const asked = await run.ask(text);
          if ("refusal" in asked) return json({ error: asked.refusal }, asked.status);
          return json(asked);
        }
        case "POST /runs/:id/close":
        case "POST /runs/:id/finish": {
          const run = env.RUN.getByName(id);
          const view = await run.view();
          if (!view) return json({ error: `No run ${id}.` }, 404);
          let branch = "";
          if (parts[2] === "finish") {
            try {
              branch = await run.verifyFinish();
            } catch (error) {
              return json({ error: (error as Error).message }, 409);
            }
          }
          const instance = await env.RUN_WORKFLOW.get(id);
          const { status } = await instance.status();
          if (status === "waiting" || status === "running") {
            await instance.terminate();
          }
          await run.report("closed", branch ? `Closed. ${branch}` : "Closed.");
          const closed: CloseResult = { ...(await run.destroy()), ...(branch ? { branch } : {}) };
          return json(closed);
        }
        case "GET /codex-login": {
          const login = latestCodexLogin(env);
          return json({ changed: login !== env.CODEX_AUTH_JSON, login });
        }
        default:
          return json({ error: "not found" }, 404);
      }
    } catch (error) {
      return json({ error: (error as Error).message }, 500);
    }
  },
} satisfies ExportedHandler<Env>;
