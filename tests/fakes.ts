// Fakes for the runner commands' tests: each run's runner API on its socket, and command-line
// tools on PATH that record their calls.
import { spawn } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { join } from "node:path";

export type Request = { runId: string; method: string; path: string; body: unknown };

type Routes = Record<string, [number, unknown] | ((request: Request) => [number, unknown])>;

// A runner API on each run's socket in `runnerDir`, as each run's own workerd serves it. It answers
// from `routes` ("METHOD /path" → [status, body] or a function) and records each request. It
// serves a run once its folder has a `serving` file, which the fake workerd tab writes, and, on
// `serve()`, every run that `routes` names.
export const fakeRunner = async (routes: Routes, runnerDir: string) => {
  const requests: Request[] = [];
  const servers = new Map<string, Server>();
  const handler = (runId: string) => (req: IncomingMessage, res: ServerResponse) => {
    let text = "";
    req.on("data", (chunk) => (text += chunk));
    req.on("end", () => {
      const request = {
        runId,
        method: req.method!,
        path: req.url!,
        body: text ? JSON.parse(text) : undefined,
      };
      requests.push(request);
      const route = routes[`${request.method} ${request.path.split("?")[0]}`];
      const [status, body] =
        typeof route === "function" ? route(request) : (route ?? [404, { error: "not found" }]);
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    });
  };
  const listen = async (runId: string) => {
    const socket = join(runnerDir, runId, "api.sock");
    if (servers.has(runId) && existsSync(socket)) return;
    servers.get(runId)?.close();
    mkdirSync(join(runnerDir, runId), { recursive: true });
    rmSync(socket, { force: true });
    const server = createServer(handler(runId));
    servers.set(runId, server);
    await new Promise<void>((resolve) => server.listen(socket, resolve));
  };
  const named = () =>
    Object.keys(routes).flatMap((key) => /^\w+ \/runs\/([a-z0-9-]+)(?:\/|$)/.exec(key)?.[1] ?? []);
  const started = () =>
    existsSync(runnerDir)
      ? readdirSync(runnerDir).filter((runId) => existsSync(join(runnerDir, runId, "serving")))
      : [];
  // Serves the runs `routes` name, again after ctrl removed their folders.
  const serve = async () => {
    for (const runId of named()) await listen(runId);
  };
  await serve();
  // Serves each run a workerd tab started.
  const poll = setInterval(async () => {
    for (const runId of started()) if (!servers.has(runId)) await listen(runId);
  }, 50);
  return {
    requests,
    serve,
    close: async () => {
      clearInterval(poll);
      await Promise.all(
        [...servers.values()].map((server) => new Promise((resolve) => server.close(resolve))),
      );
    },
  };
};

// Writes an executable that appends "<name> <args>" to calls.log, then runs `body`.
export const fakeTool = (bin: string, name: string, body = "") => {
  const path = join(bin, name);
  writeFileSync(path, `#!/bin/bash\necho "${name} $*" >> "${join(bin, "calls.log")}"\n${body}\n`);
  chmodSync(path, 0o755);
};

export const calls = (bin: string) => {
  try {
    return readFileSync(join(bin, "calls.log"), "utf8").trim().split("\n").filter(Boolean);
  } catch {
    return [];
  }
};

// A Herdr that answers workspace and tab calls. Workspaces listed in `workspaces.json` (labels)
// appear in `workspace list`. It runs a tab's command only when it is the fake workerd's.
export const fakeHerdr = (bin: string) =>
  fakeTool(
    bin,
    "herdr",
    `m="$1"; [ "$1" = --machine ] && shift 2
case "$1 $2" in
  "--version ") echo "herdr 0.5.1" ;;
  "status server") [ -n "\${HERDR_SERVER_DOWN:-}" ] && { echo '{"running":false,"version":null}'; exit 0; }; v="\${HERDR_SERVER_VERSION:-0.5.1}"; [ "$m" = --machine ] && v="\${HERDR_HOST_VERSION:-$v}"; echo "{\\"running\\":true,\\"version\\":\\"$v\\"}" ;;
  "workspace create") echo '{"result":{"workspace":{"workspace_id":"w9"},"tab":{"tab_id":"w9:t1"},"root_pane":{"pane_id":"w9:p1"}}}' ;;
  "tab create") n=$(( $(grep -c "tab create" "${join(bin, "calls.log")}") + 1 )); echo "{\\"result\\":{\\"tab\\":{\\"tab_id\\":\\"w9:t$n\\"},\\"root_pane\\":{\\"pane_id\\":\\"w9:p$n\\"}}}" ;;
  "pane run") if [[ "$4" == *fake-workerd* ]]; then bash -c "$4"; fi ;;
  "machine list") printf 'b72\tremote-host\tremote-host\tdefault\tenabled\n' ;;
  "workspace list") labels="$(cat "${join(bin, "workspaces.json")}" 2>/dev/null || echo '[]')"; echo "{\\"result\\":{\\"workspaces\\":$(echo "$labels" | jq -c '[.[] | if type == "string" then {workspace_id: ("w-" + .), label: .} else . end]')}}" ;;
esac`,
  );

// Runs a command without blocking this process, so the in-process fake runner can answer it.
export const exec = (
  command: string,
  args: string[],
  options: { cwd?: string; env?: NodeJS.ProcessEnv; input?: string; timeout?: number } = {},
) =>
  new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve, reject) => {
    const child = spawn(command, args, { cwd: options.cwd, env: options.env });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    const timer = setTimeout(() => child.kill(), options.timeout ?? 20_000);
    child.on("error", reject);
    child.on("close", (status) => {
      clearTimeout(timer);
      resolve({ status, stdout, stderr });
    });
    child.stdin.end(options.input ?? "");
  });
