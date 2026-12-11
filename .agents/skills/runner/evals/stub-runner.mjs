// A stand-in for one run's runner, so the evals dispatch without starting sandboxes or agents.
// It answers on the run's API socket, as the real runner does, and accepts every job and close
// request. `ctrl dispatch` starts it in the run's workerd tab when CTRL_RUNNER_SERVE names it.
// Usage: node stub-runner.mjs <log file> <run id> [existing]
// "existing" starts it with the run already at its draft PR. Every stub appends to the log file.
import { appendFileSync, mkdirSync, rmSync } from "node:fs";
import { createServer } from "node:http";

const [log, runId, existing] = process.argv.slice(2);
const dir = `${process.env.OR_RUNNER_DIR || `${process.env.HOME}/.orchestrator`}/${runId}`;
const note = (line) => {
  appendFileSync(log, `${line}\n`);
  console.log(line);
};
let run = existing ? { runId, status: "pr_open" } : null;
mkdirSync(dir, { recursive: true });
rmSync(`${dir}/api.sock`, { force: true });
createServer((request, response) => {
  let body = "";
  request.on("data", (chunk) => (body += chunk));
  request.on("end", () => {
    const send = (status, value) => {
      response.writeHead(status, { "content-type": "application/json" });
      response.end(JSON.stringify(value));
    };
    const path = new URL(request.url, "http://stub").pathname;
    const [, resource, id, action] = path.split("/");
    if (request.method === "GET" && path === "/health") return send(200, { ok: true });
    if (request.method === "POST" && path === "/runs") {
      const job = JSON.parse(body);
      if (run) return send(409, { error: "exists", runId });
      run = { runId, issue: job.issue, status: "building" };
      note(`dispatched ${job.runId} builder=${job.builder} reviewer=${job.reviewer}`);
      return send(201, { runId });
    }
    if (resource === "runs" && run && id === runId) {
      if (request.method === "GET" && !action) {
        return send(200, {
          ...run,
          container: `stub-${id}`,
          events: [],
          prompt: null,
          canFinish: false,
        });
      }
      if (request.method === "POST" && action === "close") {
        run.status = "closed";
        note(`closed ${id}`);
        return send(200, { destroyed: true });
      }
    }
    if (request.method === "GET" && path === "/codex-login") return send(200, { changed: false });
    return send(404, { error: "not found" });
  });
}).listen(`${dir}/api.sock`);
