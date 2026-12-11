// Runs the real runner Worker on standalone workerd with Docker and a test sandbox image whose
// `claude` and `codex` are scripted fakes. "GitHub" is the fake on the host (../fake-github.ts),
// which the Run object reaches over HTTP as it reaches GitHub; the sandbox never does.
import { execFileSync, spawn, spawnSync, type ChildProcess } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { connect, createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { isEnded, parseSpans, type RunStatus, type RunView } from "@orchestrator/run-protocol";
import { workerdConfig, type RunFolder } from "../../../../src/run-host.ts";
import { fakeGitHub, type FakeGitHub } from "../fake-github.ts";

export const runnerRoot = fileURLToPath(new URL("../../", import.meta.url));
const orchestratorRoot = join(runnerRoot, "../..");
const workerdBin = join(runnerRoot, "node_modules/.bin/workerd");
export const testImage = "or-runner-sandbox:test";

const git = (cwd: string, args: string[], input?: string | Buffer, env?: NodeJS.ProcessEnv) =>
  execFileSync("git", args, { cwd, input, env: { ...process.env, ...env } })
    .toString()
    .trim();

export const buildTestImage = () => {
  const result = spawnSync(
    "docker",
    ["build", "--pull", "-q", "-t", testImage, "-f", "tests/integration/sandbox/Dockerfile", "."],
    { cwd: runnerRoot, encoding: "utf8" },
  );
  if (result.status !== 0) throw new Error(`docker build failed: ${result.stderr}`);
};

const dockerSocket = () => {
  const host = execFileSync("docker", [
    "context",
    "inspect",
    "--format",
    "{{.Endpoints.docker.Host}}",
  ])
    .toString()
    .trim();
  return host.replace(/^unix:\/\//, "");
};

export const secrets = {
  CLAUDE_CODE_OAUTH_TOKEN: "test-claude-token",
  CODEX_AUTH_JSON: Buffer.from('{"login":"test-codex-v1"}\n').toString("base64"),
  GITHUB_TOKEN: "test-github-token",
};

// The project's development keys, as ctrl run serve gives them to workerd.
export const projectKeys = { FIXTURE_KEY: "fixture-dev-value" };

// ---- workerd ----

export type Runner = {
  url: string;
  // The runner's GitHub: one repository per fixture, PRs numbered per repository.
  github: FakeGitHub;
  // The host's runner folder: each run's api.sock forwards to this runner.
  runnerDir: string;
  // The fake Herdr's folder, for ctrl's own environment.
  herdrDir: string;
  // Opens a run's builder and reviewer tabs: the real `ctrl run agent` with a fake Herdr.
  attachTabs: (runId: string) => void;
  // Types a message into a run's builder or reviewer tab, as a person would.
  typeTo: (runId: string, role: "builder" | "reviewer", text: string) => void;
  // The viewer-only socket that the preview gateway serves.
  publicUrl: string;
  // The device preview socket of the run named in the `preview` option, as TCP.
  previewUrl: string;
  restart: () => Promise<void>;
  stop: () => Promise<void>;
  log: () => string;
};

// The production config with the test's port, image, and the fake GitHub on the host.
const testConfig = (
  name: string,
  port: number,
  image: string,
  github: FakeGitHub,
  previewRun?: string,
) => {
  let config = readFileSync(join(runnerRoot, "workerd/config.capnp"), "utf8");
  if (previewRun) {
    // The preview socket exactly as ctrl run serve generates it for a device-preview run, with
    // TCP in place of its unix address.

    const socket = workerdConfig(
      config,
      { dir: `/r/${previewRun}` } as RunFolder,
      "unix:///d",
      undefined,
      true,
    ).match(/\(name = "preview"[\s\S]*?\]\)\),/);
    if (!socket) throw new Error("No preview socket.");
    config = config.replace(
      "# @PREVIEW_SOCKET@",
      socket[0].replace(`unix:/r/${previewRun}/preview.sock`, `127.0.0.1:${port + 2}`),
    );
  }
  const replace = (from: string, to: string) => {
    if (!config.includes(from)) throw new Error(`config.capnp no longer contains ${from}`);
    config = config.replace(from, to);
  };
  // TCP in place of the run's unix sockets, so the tests can use fetch and WebSocket.
  replace("unix:@RUN_DIR@/api.sock", `127.0.0.1:${port}`);
  replace("unix:@RUN_DIR@/viewer.sock", `127.0.0.1:${port + 1}`);
  replace("or-runner-sandbox:local", image);
  replace(`"unix:@DOCKER_SOCKET@"`, `"unix:${dockerSocket()}"`);
  replace('text = "https://github.com"', `text = "${github.git}"`);
  replace('text = "https://api.github.com"', `text = "${github.api}"`);
  // The Run object reaches the fake GitHub on this machine, which workerd's default outbound
  // network, public addresses only, refuses.
  replace(
    '(name = "runner", worker = .app),',
    '(name = "runner", worker = .app),\n    (name = "test-network", network = (allow = ["public", "private", "local"])),',
  );
  replace(
    'compatibilityFlags = ["experimental"],',
    'compatibilityFlags = ["experimental"],\n  globalOutbound = "test-network",',
  );
  // Next to the real config, so its relative embed of ../dist/worker.js resolves.
  const path = join(runnerRoot, "workerd", `test-${name}.capnp`);
  writeFileSync(path, config);
  return path;
};

// `image` replaces the test sandbox image, as a project's dev container does; `env` adds to
// workerd's environment, as ctrl run serve's DEV_ENV does.
export const startRunner = async (
  name: string,
  options: { image?: string; env?: Record<string, string>; preview?: string } = {},
): Promise<Runner> => {
  const port = 19000 + 2 * Math.floor(Math.random() * 500);
  const data = join(runnerRoot, ".test-data", name);
  rmSync(data, { recursive: true, force: true });
  mkdirSync(join(data, "do"), { recursive: true });
  mkdirSync(join(data, "workflows"), { recursive: true });
  const github = await fakeGitHub(secrets.GITHUB_TOKEN);
  const config = testConfig(name, port, options.image ?? testImage, github, options.preview);
  let child: ChildProcess;
  let output = "";
  const url = `http://127.0.0.1:${port}`;
  const start = async () => {
    child = spawn(
      workerdBin,
      [
        "serve",
        "--experimental",
        config,
        "config",
        "--directory-path",
        `runner-do-storage=${join(data, "do")}`,
        "--directory-path",
        `runner-workflows-storage=${join(data, "workflows")}`,
      ],
      {
        env: {
          OR_CPUS: "",
          ...process.env,
          ...secrets,
          PROJECT_ENV: JSON.stringify(projectKeys),
          ...options.env,
        },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    child.stdout!.on("data", (chunk) => (output += chunk));
    child.stderr!.on("data", (chunk) => (output += chunk));
    for (let i = 0; i < 100; i += 1) {
      try {
        if ((await fetch(`${url}/health`)).ok) return;
      } catch {}
      await sleep(100);
    }
    throw new Error(`workerd did not start:\n${output}`);
  };
  const kill = async () => {
    if (child.exitCode !== null) return;
    const exited = new Promise((resolve) => child.once("exit", resolve));
    child.kill("SIGKILL");
    await exited;
  };
  await start();
  const tabs: ChildProcess[] = [];
  const panes = mkdtempSync(join(tmpdir(), "or-panes-"));
  // ctrl reaches a run's runner on the run's API socket; here each run's socket forwards to the
  // test runner's port. A short folder, since a socket's path has a length limit.
  const runnerDir = mkdtempSync("/tmp/or-it-");
  const forwards: Server[] = [];
  const attachTabs = (runId: string) => {
    // The run's folder as ctrl lays it out (src/run-host.ts).
    mkdirSync(join(runnerDir, runId));
    const forward = createServer((client) => {
      const origin = connect(port, "127.0.0.1");
      client.pipe(origin).pipe(client);
      client.on("error", () => origin.destroy());
      origin.on("error", () => client.destroy());
    });
    forward.listen(join(runnerDir, runId, "api.sock"));
    forwards.push(forward);
    for (const role of ["builder", "reviewer"]) {
      const pane = `${runId}-${role}`;
      execFileSync("mkfifo", [join(panes, pane)]);
      // Read and write, so the tab's stdin never sees the end of input between pastes.
      const input = openSync(join(panes, pane), "r+");
      const tab = spawn(
        process.execPath,
        [join(orchestratorRoot, "src/cli.ts"), "run", "agent", runId, role],
        {
          env: {
            ...process.env,
            PATH: `${join(runnerRoot, "tests/integration/bin")}:${process.env.PATH}`,
            OR_RUNNER_DIR: runnerDir,
            HERDR_PANE_ID: pane,
            FAKE_HERDR_DIR: panes,
          },
          stdio: [input, "pipe", "pipe"],
          detached: true,
        },
      );
      tab.stdout!.on("data", (chunk) => (output += `[${pane}] ${chunk}`));
      tab.stderr!.on("data", (chunk) => (output += `[${pane}] ${chunk}`));
      tabs.push(tab);
    }
  };
  return {
    url,
    github,
    runnerDir,
    herdrDir: panes,
    attachTabs,
    typeTo: (runId, role, text) => {
      for (const keys of [`\x1b[200~${text}\x1b[201~`, "\r"]) {
        execFileSync(
          join(runnerRoot, "tests/integration/bin/herdr"),
          ["pane", "send-text", `${runId}-${role}`, keys],
          { env: { ...process.env, FAKE_HERDR_DIR: panes } },
        );
      }
    },
    publicUrl: `http://127.0.0.1:${port + 1}`,
    previewUrl: `http://127.0.0.1:${port + 2}`,
    restart: async () => {
      await kill();
      await start();
    },
    stop: async () => {
      for (const tab of tabs) {
        try {
          process.kill(-tab.pid!, "SIGKILL");
        } catch {}
      }
      rmSync(panes, { recursive: true, force: true });
      for (const forward of forwards) forward.close();
      rmSync(runnerDir, { recursive: true, force: true });
      await kill();
      await github.close();
      if (!process.env.KEEP_CONFIG) rmSync(config, { force: true });
    },
    log: () => output,
  };
};

export { orchestratorRoot };

export const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// ---- Fixture repositories ----

export type Fixture = { baseCommit: string; pack: string; repo: string };

let fixtures = 0;

// A repository with the given files, committed once: on `runner`'s GitHub as staging, in a
// repository of its own, and as dispatch's base snapshot, a pack of that commit and its tree.
export const fixture = (files: Record<string, string>, runner: Runner): Fixture => {
  fixtures += 1;
  const repo = `sample-owner/fixture-${fixtures}`;
  const dir = mkdtempSync(join(tmpdir(), "or-fixture-"));
  git(dir, ["init", "-q", "-b", "main"]);
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), content);
  }
  git(dir, ["add", "-A"]);
  git(dir, [
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.test",
    "commit",
    "-q",
    "-m",
    "base",
  ]);
  const baseCommit = git(dir, ["rev-parse", "HEAD"]);
  runner.github.seed(repo, dir, baseCommit);
  const pack = execFileSync(
    "sh",
    ["-c", "git rev-list --objects --no-walk HEAD | git pack-objects -q --stdout"],
    {
      cwd: dir,
    },
  ).toString("base64");
  rmSync(dir, { recursive: true, force: true });
  return { baseCommit, pack, repo };
};

// The PRs on the runner's GitHub for a fixture's repository.
export const pulls = (runner: Runner, repo: string) => runner.github.pulls(repo);

// A file on a branch of a fixture's repository on the runner's GitHub.
export const remoteFile = (runner: Runner, repo: string, branch: string, path: string) =>
  runner.github.file(repo, branch, path);

// ---- Runner API client ----

export const client = (runner: Runner) => {
  const call = async (method: string, path: string, body?: unknown) => {
    const response = await fetch(`${runner.url}${path}`, {
      method,
      headers: body === undefined ? {} : { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: response.status, body: (await response.json()) as Record<string, unknown> };
  };
  const view = async (runId: string) =>
    (await call("GET", `/runs/${runId}`)).body as unknown as RunView;
  // The run's spans from GET /runs/:id/spans, as the one TracesData JSON it serves.
  const spans = async (runId: string) => {
    const response = await fetch(`${runner.url}/runs/${runId}/spans`);
    if (response.status !== 200) throw new Error(`GET spans answered ${response.status}`);
    return parseSpans(await response.json());
  };
  // The run's logs from GET /runs/:id/logs: the names and contents of the files in the tar of the
  // sandbox's /workspace/logs/.
  const logs = async (runId: string) => {
    const { status, body } = await call("GET", `/runs/${runId}/logs`);
    if (status !== 200) throw new Error(`GET logs answered ${status}`);
    const dir = mkdtempSync(join(tmpdir(), "or-run-logs-"));
    try {
      const untar = spawnSync("tar", ["-xf", "-", "-C", dir], {
        input: Buffer.from(String(body.tar), "base64"),
      });
      if (untar.status !== 0) throw new Error(`The logs are not a tar: ${untar.stderr}`);
      const files: Record<string, string> = {};
      for (const name of readdirSync(dir, { recursive: true, encoding: "utf8" })) {
        if (statSync(join(dir, name)).isFile()) files[name] = readFileSync(join(dir, name), "utf8");
      }
      return files;
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
  return {
    call,
    view,
    spans,
    logs,
    // Submits a job and opens its tabs, as ctrl dispatch does.
    submit: async (job: { runId: string } & Record<string, unknown>) => {
      const submitted = await call("POST", "/runs", job);
      if (submitted.status === 201) runner.attachTabs(job.runId);
      return submitted;
    },
    // Answers the run's open prompt, as the run tab does, or the prompt at `gate`.
    answer: async (
      runId: string,
      verb: string,
      { text, gate }: { text?: string; gate?: number } = {},
    ) =>
      call("POST", `/runs/${runId}/answers`, {
        gate: gate ?? (await view(runId)).prompt?.gate ?? -1,
        verb,
        ...(text ? { text } : {}),
      }),
    close: (runId: string) => call("POST", `/runs/${runId}/close`),
    // Waits for an event with one of the statuses after the first `after` events, and fails
    // early on a final status, and on a recovery pause the test did not wait for: the fakes never
    // drop the network, so a pause is a bug, and waiting out the runner's automatic retries would
    // only hide it until the timeout. A pause that lasts under 5 s is one a test answered.
    waitFor: async (runId: string, statuses: RunStatus[], after = 0, timeoutMs = 90_000) => {
      const started = Date.now();
      let seen = after;
      let paused: { at: number; since: number } | undefined;
      for (;;) {
        const current = await view(runId);
        const fresh = current.events.slice(seen);
        seen = current.events.length;
        const hit = fresh.find((event) => statuses.includes(event.status));
        if (hit) return { view: current, event: hit };
        const ended = fresh.find((event) => isEnded(event.status));
        if (ended) {
          throw new Error(
            `Run ${runId} ended as ${ended.status} while waiting for ${statuses.join("|")}: ${ended.message}\n${current.events.map((e) => `${e.status}: ${e.message}`).join("\n")}`,
          );
        }
        const last = current.events.length - 1;
        const pause = last >= after && current.events[last]?.status === "awaiting_recovery";
        if (!pause) paused = undefined;
        else if (paused?.at !== last) paused = { at: last, since: Date.now() };
        else if (Date.now() - paused.since > 5000) {
          throw new Error(
            `Run ${runId} paused for recovery while waiting for ${statuses.join("|")}: ${current.events[last]!.message}\n${runner.log().slice(-3000)}`,
          );
        }
        if (Date.now() - started > timeoutMs) {
          throw new Error(
            `Timed out waiting for ${statuses.join("|")} on ${runId}:\n${current.events.map((e) => `${e.status}: ${e.message}`).join("\n")}\n${runner.log().slice(-3000)}`,
          );
        }
        await sleep(500);
      }
    },
  };
};

// Runs a command in a container as the node user and returns its output.
export const inContainer = (container: string, script: string) =>
  execFileSync("docker", [
    "exec",
    "-u",
    "node",
    "-w",
    "/workspace/repo",
    container,
    "bash",
    "-c",
    script,
  ])
    .toString()
    .trim();

// 1 while the container exists, running or stopped, else 0.
export const containerCount = (container: string) =>
  execFileSync("docker", ["ps", "-aq", "--filter", `name=^${container}$`])
    .toString()
    .trim()
    .split("\n")
    .filter(Boolean).length;

export const removeContainers = (containers: string[]) => {
  for (const container of containers) {
    spawnSync("docker", ["rm", "-f", container, `${container}-proxy`]);
  }
};
