// `ctrl run serve`: the run's workerd tab. It builds the sandbox image from the run's runtime, the
// package of a commit of GitHub's main (see runtime.ts), writes the run's
// config into its folder, and runs workerd in the foreground with the runner's secrets,
// which only workerd's memory holds. Running it again after a crash picks the run up where it
// was. `ctrl close` stops workerd by the process ID recorded here.
import type { ChildProcess } from "node:child_process";
import {
  appendFileSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Attributes } from "@orchestrator/run-protocol";
import { applyLimits, dockerResources, limitsFor, maxRuns, type Limits } from "./limits.ts";
import { run as runCommand, runAsync } from "./process.ts";
import {
  previewPort,
  previewSocket,
  runFolder,
  runnerDirFor,
  secretsFileFor,
  startTailscale,
  tailscaleDnsName,
  tailscaleIPv4,
  workerdConfig,
} from "./run-host.ts";
import { recordedCommit } from "./runtime.ts";
import { projectSecrets } from "./secrets.ts";
import {
  baseImage,
  buildDevImage,
  checkoutBase,
  devValues,
  readDevContainer,
  runInitializeCommand,
  substituteLocalEnv,
} from "./dev-container.ts";
import { noteSecret } from "./telemetry.ts";

// Writes a step of this tab into the run's trace: a span, or an error span when `error` is given.
export type SpanRecorder = (
  name: string,
  startMs: number,
  attributes: Attributes,
  error?: unknown,
) => void;

export const limitsSpan = "sandbox limits";

// Applies the limits to the run's sandbox container once it runs, and again for a container that
// replaces it. A failure is shown in the tab and recorded, and the run goes on.
export const applyWhenStarted = async (options: {
  runId: string;
  limits: Limits;
  env: NodeJS.ProcessEnv;
  write: (text: string) => void;
  record: SpanRecorder;
  signal: AbortSignal;
  // The run's sandbox container name from the runner's view; undefined until it names one.
  container: () => Promise<string | undefined>;
  // The ID of the container if Docker runs it.
  running: (name: string) => Promise<string | undefined>;
  apply?: (container: string, limits: Limits) => Promise<void>;
  pollMs?: number;
}) => {
  const { runId, limits, env, write, record, signal } = options;
  const apply =
    options.apply ??
    (async (container: string, applied: Limits) => {
      await applyLimits(container, applied, env);
    });
  let applied: string | undefined;
  while (!signal.aborted) {
    try {
      const name = await options.container();
      const id = name ? await options.running(name) : undefined;
      if (name && id && id !== applied) {
        applied = id;
        const startMs = Date.now();
        const attributes: Attributes = {
          "or.run.id": runId,
          "or.container": name,
          "or.limits.cpus": limits.cpus,
          "or.limits.memory_bytes": limits.memoryBytes,
          "or.limits.or_cpus": limits.workers,
        };
        try {
          await apply(name, limits);
          write(
            `[serve] limited the sandbox ${name} to ${limits.cpus} CPUs and ${Math.round(limits.memoryBytes / 2 ** 20)} MiB\n`,
          );
          record(limitsSpan, startMs, attributes);
        } catch (error) {
          write(
            `[serve] could not limit the sandbox ${name}; the run goes on without: ${(error as Error).message}\n`,
          );
          record(limitsSpan, startMs, attributes, error);
        }
      }
    } catch {
      // The runner or Docker did not answer yet; look again.
    }
    await new Promise((resolve) => {
      const timer = setTimeout(resolve, options.pollMs ?? 1000);
      signal.addEventListener(
        "abort",
        () => {
          clearTimeout(timer);
          resolve(undefined);
        },
        { once: true },
      );
    });
  }
};

// The limits for this host: the Docker VM's share per active run. A failure to work them out is
// shown and recorded, and the run goes on without limits.
const workOutLimits = (
  env: NodeJS.ProcessEnv,
  write: (text: string) => void,
  record: SpanRecorder | undefined,
) => {
  const startMs = Date.now();
  try {
    return limitsFor(dockerResources(env), maxRuns(env));
  } catch (error) {
    write(
      `[serve] could not work out the sandbox's limits; the run goes on without: ${(error as Error).message}\n`,
    );
    record?.(limitsSpan, startMs, {}, error);
    return undefined;
  }
};

const secretNames = ["CLAUDE_CODE_OAUTH_TOKEN", "CODEX_AUTH_JSON", "GITHUB_TOKEN"];

// Starts the run's runner once. `started` is called when workerd is running, after which a
// failure is the run's, not the start's.
const startRun = async (
  runId: string,
  root: string,
  env: NodeJS.ProcessEnv,
  write: (text: string) => void,
  started: () => void,
  record?: SpanRecorder,
  view?: () => Promise<{ container?: unknown }>,
): Promise<number> => {
  const runnerDir = runnerDirFor(env.HOME ?? "", env);
  const folder = runFolder(runnerDir, runId);
  // A build runs in a checkout only, and never starts Nx's background daemon.
  const buildEnv = { ...env, NX_DAEMON: "false" };
  const source = root;
  const run = (command: string, args: string[], what: string) => {
    return runCommand(command, args, {
      cwd: source,
      env: buildEnv,
      what,
    }).stdout.trim();
  };

  // The secrets, checked before the long builds.
  const file = secretsFileFor(env.HOME?.trim() || homedir(), env);
  if (!existsSync(file)) {
    throw new Error(`No ${file}. Store the runner's secrets with ctrl secrets set.`);
  }
  const decrypted = runCommand(
    "sops",
    ["decrypt", "--input-type", "dotenv", "--output-type", "json", file],
    { env, what: `Decrypting ${file}` },
  );
  const secrets = JSON.parse(decrypted.stdout) as Record<string, string>;
  for (const name of secretNames) {
    if (!secrets[name])
      throw new Error(`${file} has no ${name}. Store it with ctrl secrets set ${name}.`);
  }
  // The project's development keys on this machine, which the runner sets in the run's sandbox.
  // The workerd tab's command names the project (OR_PROJECT); none means no keys.
  const project = env.OR_PROJECT?.trim();
  const projectKeys = project ? projectSecrets(project, env) : {};
  for (const [name, value] of Object.entries(projectKeys)) {
    if (value.length >= 8) noteSecret(name, value);
  }
  if (Object.keys(projectKeys).length > 0) {
    write(`[serve] ${project}'s development keys: ${Object.keys(projectKeys).join(", ")}\n`);
  }

  // This tab runs the run's own runtime, the package of the commit dispatch picked, so `root` is
  // that runtime: it keeps it after main has moved. Its Worker is built into the package, in the
  // read-only Nix store; anywhere else, as in development, it is built here.
  const commit = recordedCommit(runnerDir, runId) ?? "unknown";
  const runner = join(source, "apps/runner");
  if (!realpathSync(source).startsWith("/nix/store/")) {
    write(`[serve] building the Worker in ${source}\n`);
    run("pnpm", ["exec", "nx", "build", "runner", "--output-style=static"], "Building the Worker");
  }
  // The agents' current releases, so the image's install layer rebuilds when one is new.
  const version = (name: string) =>
    runCommand("pnpm", ["view", name, "version"], {
      cwd: source,
      env,
      allowFailure: true,
    }).stdout.trim() || "latest";
  const claudeCode = version("@anthropic-ai/claude-code");
  const codex = version("@openai/codex");
  const playwrightCli = version("@playwright/cli");
  write(
    `[serve] building the sandbox image or-runner-sandbox:local (Claude Code ${claudeCode}, Codex ${codex}, Playwright CLI ${playwrightCli})\n`,
  );
  run(
    "docker",
    [
      "build",
      "--pull",
      "-q",
      "-t",
      "or-runner-sandbox:local",
      "--label",
      `or.runner.commit=${commit}`,
      "--build-arg",
      `CLAUDE_CODE_VERSION=${claudeCode}`,
      "--build-arg",
      `CODEX_VERSION=${codex}`,
      "--build-arg",
      `PLAYWRIGHT_CLI_VERSION=${playwrightCli}`,
      join(runner, "sandbox"),
    ],
    "Building the sandbox image",
  );

  mkdirSync(folder.durableObjects, { recursive: true });
  mkdirSync(folder.workflows, { recursive: true });
  // The project's dev container, from the base commit dispatch left in the run's folder: the
  // sandbox's image built from its Dockerfile, and its containerEnv. Every run gets DEV_NAME and
  // DEV_PORT_BASE, which ${localEnv:…} in containerEnv can use.
  const dev = await devValues(runnerDir, runId, project);
  const checkout = checkoutBase(folder, env);
  const devContainer = checkout && readDevContainer(checkout.dir, checkout.commit);
  let image = baseImage;
  if (checkout && devContainer?.build?.dockerfile) {
    image = buildDevImage(project ?? "project", checkout, devContainer, env, write);
  }
  const local = { ...env, ...dev };
  const devEnv = Object.fromEntries(
    Object.entries(devContainer?.containerEnv ?? {}).map(([name, value]) => [
      name,
      substituteLocalEnv(value, local),
    ]),
  );
  write(`[serve] DEV_NAME=${dev.DEV_NAME} DEV_PORT_BASE=${dev.DEV_PORT_BASE}\n`);
  // The project's services, started on this machine before the sandbox, every time the tab starts.
  if (checkout && devContainer?.initializeCommand) {
    await runInitializeCommand(devContainer.initializeCommand, checkout.dir, dev, env, write);
  }
  rmSync(folder.api, { force: true });
  rmSync(folder.viewer, { force: true });
  rmSync(previewSocket(folder), { force: true });
  // A device-preview run's address, worked out here on its host: the host's MagicDNS name and
  // the last port of the run's block. Without Tailscale the sandbox gets no OR_PREVIEW_URL; the
  // run tab says how to start it, and the run goes on.
  let previewUrl = "";
  if (devContainer?.preview) {
    const address = tailscaleIPv4(env);
    const name = address ? tailscaleDnsName(env) : undefined;
    if (address && name) {
      previewUrl = `https://${name}:${previewPort(dev.DEV_PORT_BASE)}`;
      write(`[serve] device preview at ${previewUrl}\n`);
    } else {
      write(
        `[serve] Tailscale is not running on this host, so the sandbox gets no OR_PREVIEW_URL. Start it with: ${startTailscale}\n`,
      );
    }
  }
  const dockerSocket = run(
    "docker",
    ["context", "inspect", "--format", "{{.Endpoints.docker.Host}}"],
    "Finding the Docker socket",
  );
  copyFileSync(join(runner, "dist/worker.js"), join(folder.dir, "worker.js"));
  writeFileSync(
    folder.config,
    workerdConfig(
      readFileSync(join(runner, "workerd/config.capnp"), "utf8"),
      folder,
      dockerSocket,
      image,
      Boolean(devContainer?.preview),
    ),
  );

  write(
    `[serve] workerd for ${runId} on ${folder.api} (API) and viewer.sock, started ${new Date().toLocaleString("sv")}\n`,
  );
  // The sandbox's share of the machine: applied to its container when it starts, and OR_CPUS in
  // it, through workerd.
  const limits = workOutLimits(env, write, record);
  const watching = new AbortController();
  if (limits && record && view) {
    const quiet = (args: string[]) =>
      runAsync("docker", args, { env, stdio: ["ignore", "pipe", "pipe"] }).then((result) =>
        result.stdout.trim(),
      );
    void applyWhenStarted({
      runId,
      limits,
      env,
      write,
      record,
      signal: watching.signal,
      container: async () => {
        const { container } = await view();
        return typeof container === "string" && container ? container : undefined;
      },
      running: async (name) =>
        (await quiet(["ps", "-q", "--filter", `name=^${name}$`])) || undefined,
    });
  }
  // Closing the tab ends workerd with it.
  let workerd: ChildProcess | undefined;
  const forward = (signal: NodeJS.Signals) => () => workerd?.kill(signal);
  const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
  const handlers = signals.map((signal) => [signal, forward(signal)] as const);
  for (const [signal, handler] of handlers) process.on(signal, handler);
  // workerd's own binary, which its install puts in place of its JavaScript launcher. Not the
  // node_modules/.bin shim: pnpm writes that before the runtime package's build installs the
  // binary, so there it would start the binary with node.
  const exit = await runAsync(
    join(runner, "node_modules/workerd/bin/workerd"),
    [
      "serve",
      "--experimental",
      folder.config,
      "config",
      "--directory-path",
      `runner-do-storage=${folder.durableObjects}`,
      "--directory-path",
      `runner-workflows-storage=${folder.workflows}`,
    ],
    {
      env: {
        ...env,
        ...secrets,
        PROJECT_ENV: JSON.stringify(projectKeys),
        DEV_ENV: JSON.stringify(devEnv),
        OR_CPUS: limits ? String(limits.workers) : "",
        PREVIEW_URL: previewUrl,
      },
      // workerd's output shows in the tab and goes to workerd.log in the run's folder.
      stdio: ["inherit", "pipe", "pipe"],
      onOutput: (chunk) => {
        write(chunk.toString());
        try {
          appendFileSync(folder.log, chunk, { mode: 0o600 });
        } catch {
          // A log that cannot be written never stops the run.
        }
      },
      allowFailure: true,
      what: "workerd",
      onStart: (child) => {
        workerd = child;
        started();
        if (child.pid) writeFileSync(folder.pid, `${child.pid}\n`);
      },
    },
  ).finally(() => {
    watching.abort();
    for (const [name, handler] of handlers) process.off(name, handler);
  });
  const { status: code, signal } = exit;
  rmSync(folder.pid, { force: true });
  write(`[serve] workerd for ${runId} stopped (${signal ?? `exit ${code}`})\n`);
  return signal ? 1 : code;
};

// Serves the run. A failure to start the runner is shown and written to the run's folder, where
// `ctrl dispatch` finds it; the tab then waits for Enter and starts again with the run's same
// runtime. Without `waitForEnter`, or when it answers false, the failure is thrown. A workerd
// that stops after it has started is reported as it ends.
export const serveRun = async (
  runId: string,
  root: string,
  env: NodeJS.ProcessEnv,
  write: (text: string) => void,
  waitForEnter?: () => Promise<boolean>,
  record?: SpanRecorder,
  view?: () => Promise<{ container?: unknown }>,
): Promise<number> => {
  const folder = runFolder(runnerDirFor(env.HOME ?? "", env), runId);
  let failed: unknown;
  for (;;) {
    // A run folder removed while the tab waited means the run was closed: end, never recreate it.
    if (failed !== undefined && !existsSync(folder.dir)) {
      write(`[serve] the run folder of ${runId} is gone; ending.\n`);
      throw failed;
    }
    rmSync(folder.failure, { force: true });
    let running = false;
    try {
      return await startRun(runId, root, env, write, () => (running = true), record, view);
    } catch (error) {
      if (running || !waitForEnter) throw error;
      const message = (error as Error).message;
      // A run whose folder was removed was closed: end, and never recreate the folder.
      if (!existsSync(folder.dir)) {
        write(`[serve] the run folder of ${runId} is gone; ending.\n`);
        throw error;
      }
      try {
        writeFileSync(folder.failure, `${message}\n`);
      } catch (writeError) {
        // The folder went between the check and the write.
        if ((writeError as NodeJS.ErrnoException).code === "ENOENT") throw error;
        throw writeError;
      }
      write(
        `[serve] the runner of ${runId} failed to start: ${message}\nPress Enter to try again.\n`,
      );
      failed = error;
      if (!(await waitForEnter())) throw error;
    }
  }
};
