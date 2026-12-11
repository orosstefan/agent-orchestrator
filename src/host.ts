// Where a run runs, and what ctrl does there: this machine, or a saved Herdr machine reached over
// SSH, which runs each run from its own runtime and needs no orchestrator checkout. Each run
// has its own runner, listening on unix sockets in its folder on the host (see run-host.ts).
import { request as httpRequest } from "node:http";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import type { Readable, Writable } from "node:stream";
import { createHerdr, type Mux } from "@orchestrator/mux";
import { parseSpans, runIdPattern, type RunView, type Span } from "@orchestrator/run-protocol";
import {
  activeRunIds,
  isRunFolder,
  previewLinkFile,
  runFolder,
  runnerDirFor,
  saveBaseScript,
  stopRun,
} from "./run-host.ts";
import { prepareArgs, runtimeLinkFor, type Runtime, type RuntimePick } from "./runtime.ts";
import { saveSecret, setSecretScript } from "./secrets.ts";
import { removeServices } from "./dev-container.ts";
import type { RunClient } from "./run-tab.ts";
import { onTerminal, warn } from "./output.ts";
import { CommandError, run, runAsync } from "./process.ts";
import { untar, logsDeadlineMs } from "./run-logs.ts";
import { noteSecret, redactText } from "./telemetry.ts";

export type Host = {
  name: string;
  ssh?: string;
  herdr?: string;
  runnerDir: string;
};

export const localHost = "local";

// The saved machine's SSH did not answer while its host was resolved.
export class HostUnreachable extends CommandError {
  host: string;
  target: string;
  detail: string;
  constructor(host: string, target: string, detail: string, stdout: string, stderr: string) {
    super(`Could not reach ${host} over SSH (${target}): ${detail}`, stdout, stderr);
    this.host = host;
    this.target = target;
    this.detail = detail;
  }
}

export const orchestratorRoot = (env: NodeJS.ProcessEnv) =>
  env.CTRL_ROOT?.trim() || fileURLToPath(new URL("..", import.meta.url)).replace(/\/$/, "");

// `name` is "local" or a machine from `herdr machine list`.
export const resolveHost = (name: string, env: NodeJS.ProcessEnv): RunHost => {
  if (name === localHost) {
    return runHost({ name, runnerDir: runnerDirFor(env.HOME ?? "", env) }, env);
  }
  const list = run("herdr", ["machine", "list"], { env, allowFailure: true });
  if (list.status !== 0) {
    throw new CommandError(
      `herdr machine list failed: ${list.stderr.trim()}`,
      list.stdout,
      list.stderr,
    );
  }
  // One machine per line: id, label, SSH target, session, enabled, tab separated.
  const machine = list.stdout
    .split("\n")
    .map((line) => line.split("\t"))
    .find((fields) => fields[1]?.toLowerCase() === name.toLowerCase());
  if (!machine) {
    throw new Error(
      `No Herdr machine named ${name}. Add it with herdr machine add, or omit --host.`,
    );
  }
  const remoteHome = run("ssh", ["-o", "BatchMode=yes", machine[2], 'printf %s "$HOME"'], {
    env,
    allowFailure: true,
  });
  if (remoteHome.status !== 0 || !remoteHome.stdout) {
    throw new HostUnreachable(
      name,
      machine[2],
      remoteHome.stderr.trim(),
      remoteHome.stdout,
      remoteHome.stderr,
    );
  }
  return runHost(
    {
      name: machine[1],
      ssh: machine[2],
      herdr: machine[1],
      runnerDir: runnerDirFor(remoteHome.stdout, env),
    },
    env,
  );
};

// Herdr, started through the one subprocess helper.
export const herdr = (env: NodeJS.ProcessEnv, machine?: string): Mux =>
  createHerdr({
    env,
    machine,
    exec: (command, args, options) => run(command, args, options),
  });

export const quote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;

export type RunnerAnswer = { status: number; body: Record<string, unknown> };

// What ctrl does on the host a run runs on. A local host does it in this process; a remote host
// does it over SSH.
export type RunHost = Host & {
  // Calls the run's runner API, through its socket.
  call: (
    runId: string,
    method: string,
    path: string,
    body?: unknown,
    timeoutMs?: number,
  ) => Promise<RunnerAnswer>;
  // Runs a POSIX shell script on this host and returns its output. Status 255 is ssh's own
  // failure on a remote host.
  shell: (script: string) => { status: number; stdout: string; stderr: string };
  // Runs this machine's herdr against the host's server: through the saved machine, so its
  // configured session, or locally for this machine.
  herdrCli: (args: string[]) => {
    status: number;
    stdout: string;
    stderr: string;
  };
  // Whether Docker answers on this host.
  dockerUp: () => Promise<boolean>;
  // The runs active on this host: those with a folder in its runner folder, until ctrl close.
  activeRuns: () => Promise<string[]>;
  // Whether this host's preview gateway runs: it advertises its link and process ID while it does.
  previewUp: () => Promise<boolean>;
  // The error the run's workerd tab wrote when it failed to start the runner, if it has not
  // retried since.
  startFailure: (runId: string) => Promise<string | undefined>;
  // Waits up to `seconds` for the run's runner to answer; false when it did not.
  waitForRunner: (runId: string, seconds: number) => Promise<boolean>;
  // Stops the run's workerd, removes its folder, and so its runtime link, and removes the
  // sandbox's egress sidecar, which workerd leaves after destroy().
  // Before that, it removes the Docker containers, volumes, and networks named with the run's
  // DEV_NAME, for a project with an initializeCommand, and returns what it could not remove.
  stop: (runId: string, container?: string) => Promise<string[]>;
  // Removes only the run's services, leaving its folder, and returns what it could not remove.
  removeServices: (runId: string) => Promise<string[]>;
  // The spans recorded for the run in its folder on this host, which a run on another host leaves
  // for the machine that holds the issue's trace to pull. A local run records in that trace.
  spans: (runId: string) => Promise<Span[]>;
  // The sandbox's logs as files, read through the run's runner and redacted on this host with
  // the secrets of the host the run runs on: a remote host's own ctrl does it, so no secret
  // travels. Fails when the runner does not answer.
  logs: (runId: string) => Promise<{ path: string; text: string }[]>;
  // What the run's workerd printed, from workerd.log in its folder on this host; empty when it
  // has none.
  workerdLog: (runId: string) => Promise<string>;
  // Builds the runtime of the commit the Mac picked on this host, with the command that needs
  // only Nix, linked from the run's folder. A run whose runtime is linked keeps it.
  prepareRuntime: (runId: string, pick: RuntimePick) => Promise<Runtime>;
  // Leaves the project's base snapshot, the pack dispatch submits, in the run's folder, where the
  // workerd tab builds the project's dev container from it.
  saveBase: (runId: string, commit: string, pack: Buffer) => void;
  // Stores a runner secret in the host's runner folder secrets.enc.env.
  saveSecret: (name: string, value: string) => void;
  mux: Mux;
};

const parseAnswer = (status: number, text: string): RunnerAnswer => {
  try {
    return { status, body: JSON.parse(text || "{}") };
  } catch {
    return { status, body: { error: text } };
  }
};

// An HTTP request to a runner's unix socket.
const request = (
  socketPath: string,
  method: string,
  path: string,
  body?: unknown,
  timeoutMs?: number,
) =>
  new Promise<RunnerAnswer>((resolve, reject) => {
    const sent = httpRequest(
      {
        socketPath,
        method,
        path,
        headers: { "content-type": "application/json" },
      },
      (response) => {
        let text = "";
        response.setEncoding("utf8");
        response.on("data", (chunk) => (text += chunk));
        response.on("end", () => resolve(parseAnswer(response.statusCode ?? 0, text)));
        response.on("error", reject);
      },
    );
    sent.on("error", reject);
    if (timeoutMs) {
      sent.setTimeout(timeoutMs, () =>
        sent.destroy(new Error(`no answer in ${timeoutMs / 1000}s`)),
      );
    }
    sent.end(body === undefined ? undefined : JSON.stringify(body));
  });

// A runner that did not answer, with why.
export class Unreachable extends Error {
  reason: string;
  constructor(host: Host, runId: string, reason: string) {
    super(
      `The runner of ${runId} on ${host.name} did not answer: ${reason}. See the workerd tab of its workspace.`,
    );
    this.reason = reason;
  }
}

const unreachable = (host: Host, runId: string, reason: string) =>
  new Unreachable(host, runId, reason);

const localRunHost = (host: Host, env: NodeJS.ProcessEnv): RunHost => {
  const call = async (
    runId: string,
    method: string,
    path: string,
    body?: unknown,
    timeoutMs?: number,
  ) => {
    try {
      return await request(runFolder(host.runnerDir, runId).api, method, path, body, timeoutMs);
    } catch (error) {
      throw unreachable(host, runId, (error as Error).message);
    }
  };
  return {
    ...host,
    call,
    shell: (script) => run("sh", ["-c", script], { env, allowFailure: true, timeout: 60_000 }),
    herdrCli: (args) => run("herdr", args, { env, allowFailure: true, timeout: 30_000 }),
    dockerUp: async () => {
      try {
        return (
          run("docker", ["info"], {
            env,
            stdio: "ignore",
            allowFailure: true,
            timeout: 20_000,
          }).status === 0
        );
      } catch {
        return false;
      }
    },
    activeRuns: async () => activeRunIds(host.runnerDir),
    previewUp: async () => {
      // The gateway's process ID is the file's third line; a file left by a killed gateway names
      // a process that is gone.
      try {
        const pid = Number(readFileSync(previewLinkFile(host.runnerDir), "utf8").split("\n")[2]);
        if (!Number.isInteger(pid) || pid <= 0) return false;
        process.kill(pid, 0);
        return true;
      } catch (error) {
        return (error as NodeJS.ErrnoException).code === "EPERM";
      }
    },
    startFailure: async (runId) => {
      try {
        return readFileSync(runFolder(host.runnerDir, runId).failure, "utf8").trim() || undefined;
      } catch {
        return undefined;
      }
    },
    waitForRunner: async (runId, seconds) => {
      const socket = runFolder(host.runnerDir, runId).api;
      for (let second = 0; second < seconds; second += 1) {
        try {
          if ((await request(socket, "GET", "/health")).status === 200) return true;
        } catch {}
        await sleep(1000);
      }
      return false;
    },
    stop: async (runId, container) => {
      if (container) {
        run("docker", ["rm", "-f", `${container}-proxy`], {
          env,
          stdio: "ignore",
          allowFailure: true,
        });
      }
      const folder = runFolder(host.runnerDir, runId);
      const failures = removeServices(folder, env);
      // The folder holds what finds the services; it stays while some could not be removed.
      if (failures.length === 0) await stopRun(folder);
      return failures;
    },
    removeServices: async (runId) => removeServices(runFolder(host.runnerDir, runId), env),
    spans: async () => [],
    logs: async (runId) => {
      const answer = await call(runId, "GET", `/runs/${runId}/logs`, undefined, logsDeadlineMs);
      if (answer.status !== 200)
        throw new Error(String(answer.body.error ?? `status ${answer.status}`));
      // A Codex login the run refreshed is a secret the host's stored copy lacks.
      const login = await call(runId, "GET", "/codex-login", undefined, logsDeadlineMs).catch(
        () => undefined,
      );
      if (login?.status === 200 && typeof login.body.login === "string") {
        noteSecret("CODEX_AUTH_JSON", login.body.login);
      }
      return untar(Buffer.from(String(answer.body.tar ?? ""), "base64")).map((file) => ({
        path: file.path,
        text: redactText(env, file.data.toString("utf8")),
      }));
    },
    workerdLog: async (runId) => {
      try {
        return readFileSync(runFolder(host.runnerDir, runId).log, "utf8");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return "";
        throw error;
      }
    },
    prepareRuntime: async (runId, pick) => {
      const result = run("bash", prepareArgs(host.runnerDir, runId, pick), {
        env,
        stdio: ["ignore", "pipe", onTerminal() ? "inherit" : "pipe"],
        what: `Preparing the runtime ${pick.commit.slice(0, 7)}`,
      });
      return runtimeOf(host, runId, result.stdout);
    },
    saveBase: (runId, commit, pack) => {
      const folder = runFolder(host.runnerDir, runId);
      mkdirSync(folder.dir, { recursive: true });
      writeFileSync(`${folder.pack}.tmp`, pack);
      renameSync(`${folder.pack}.tmp`, folder.pack);
      writeFileSync(folder.base, `${commit}\n`);
    },
    saveSecret: (name, value) => {
      const saved = saveSecret(name, value, env);
      if (saved.status !== 0) {
        throw new CommandError(
          `Saving ${name} failed: ${saved.stderr.trim()}`,
          saved.stdout,
          saved.stderr,
        );
      }
    },
    mux: herdr(env),
  };
};

const runtimeOf = (host: Host, runId: string, stdout: string): Runtime => {
  const commit = stdout.trim().split("\n").at(-1) ?? "";
  if (!/^[0-9a-f]{40}$/.test(commit)) {
    throw new Error(`Preparing the runtime on ${host.name} printed no commit: ${stdout.trim()}`);
  }
  return { dir: runtimeLinkFor(host.runnerDir, runId), commit };
};

// The command line that runs ctrl on a remote host: the ctrl of the runtime the run linked in its
// folder there, so the host runs the version the Mac picked and needs no orchestrator checkout. A
// command with no run takes the runtime of the host's newest run folder that has one; `fallback`,
// a shell command, answers when the host has none, and without it the command fails.
const ctrlOn = (host: Host, args: string[], fallback?: string) => {
  // `host <verb> <run id>` and `run <command> <run id>` name the run third; `host secrets` and
  // `host check` name none.
  const runless = args[0] === "host" && (args[1] === "secrets" || args[1] === "check");
  const runId = !runless && runIdPattern.test(args[2] ?? "") ? args[2] : "";
  const none = fallback
    ? `{ ${fallback}; exit 0; }`
    : `{ echo "ctrl: no runtime is prepared on ${host.name}; dispatch a run there first" >&2; exit 1; }`;
  // The script is POSIX sh, run by `sh -c` whatever the account's login shell is, with the ctrl
  // arguments as its positional parameters.
  const script = [
    `runner=${quote(host.runnerDir)}`,
    runId
      ? `ctrl="$runner"/${quote(runId)}/runtime/bin/ctrl; [ -x "$ctrl" ] || { ${fallback ? `[ -d "$runner"/${quote(runId)} ] || { ${fallback}; exit 0; }; ` : ""}echo "ctrl: run ${runId} has no runtime on ${host.name}" >&2; exit 1; }`
      : `ctrl=; for d in $(ls -td "$runner"/*/ 2>/dev/null); do if [ -x "$d/runtime/bin/ctrl" ]; then ctrl="$d/runtime/bin/ctrl"; break; fi; done; [ -n "$ctrl" ] || ${none}`,
    `CTRL_SPANS_IN_RUN=1 OR_RUNNER_DIR="$runner" exec "$ctrl" "$@"`,
  ].join("; ");
  return `sh -c ${quote(script)} sh ${args.map(quote).join(" ")}`;
};

// Runs a ctrl command on a remote host over SSH, its input and output this terminal's, as
// `herdr --machine` forwards a command. Returns its exit status, and what it wrote to stderr,
// which is shown here when the command ends. The command records its errors in the run's folder
// there, for this host to pull. A command run with streams other than this process's own, as a
// test runs one, gets the remote command's input and output through them instead.
export const forward = async (
  host: Host,
  args: string[],
  env: NodeJS.ProcessEnv,
  io?: { stdin: Readable; stdout: Writable },
) => {
  // The user's own `ctrl secrets … --host` stores what the first runtime's preparation needs,
  // so it also works where the host has no runtime yet: then this machine's copy of the script
  // runs there under Nix's sops and node, with the value on stdin, and a list under Nix's sops.
  // A project's keys go the same way, through `ctrl host secrets … --project <project>`.
  const sops = `export SOPS_AGE_KEY_FILE="\${SOPS_AGE_KEY_FILE:-$HOME/.config/sops/age/keys.txt}"`;
  const projected = args[0] === "host" && args[1] === "secrets" && args.at(-2) === "--project";
  const [verb, ...rest] = projected ? args.slice(2, -2) : args.slice(1);
  const project = projected ? args.at(-1)! : undefined;
  const secretsCommand = args[0] === "secrets" || projected;
  const file = project
    ? `${host.runnerDir}/project-secrets/${project}.enc.env`
    : `${host.runnerDir}/secrets.enc.env`;
  // A project with no keys yet lists none.
  const missing = project ? `[ -f ${quote(file)} ] || { echo '{"secrets":[]}'; exit 0; }; ` : "";
  const withoutRuntime = !secretsCommand
    ? undefined
    : verb === "set" && rest.length === 1
      ? `OR_RUNNER_DIR=${quote(host.runnerDir)} nix shell nixpkgs#sops nixpkgs#nodejs --command bash -c ${quote(`${sops}\n${readFileSync(setSecretScript, "utf8")}`)} set-secret ${[rest[0], ...(project ? [project] : [])].map(quote).join(" ")}`
      : verb === "list" && rest.length === 0
        ? `nix shell nixpkgs#sops nixpkgs#nodejs --command bash -c ${quote(`${sops}\nset -o pipefail; ${missing}sops decrypt --input-type dotenv --output-type dotenv ${quote(file)} | cut -d= -f1 | node -e 'const names = require("fs").readFileSync(0, "utf8").split("\\n").filter((line) => /^[A-Z][A-Z0-9_]*$/.test(line)); console.log(JSON.stringify({ secrets: names }))'`)}`
        : undefined;
  const command = ctrlOn(host, args, withoutRuntime);
  const terminal = !io || (io.stdin === process.stdin && io.stdout === process.stdout);
  const tty = terminal && process.stdin.isTTY ? ["-t"] : [];
  // The command's stdout is this terminal's; its stderr is kept, shown, and returned.
  const result = await runAsync("ssh", [...tty, "-o", "BatchMode=yes", host.ssh!, command], {
    env,
    stdio: terminal ? ["inherit", "inherit", "pipe"] : ["pipe", "pipe", "pipe"],
    allowFailure: true,
    onStart: (child) => {
      if (terminal) return;
      io.stdin.pipe(child.stdin!);
      child.stdout!.pipe(io.stdout, { end: false });
    },
  });
  if (result.stderr) warn(result.stderr);
  return { status: result.status, stderr: result.stderr };
};

// ssh itself failed: it exited 255, as for an unreachable host or a refused login.
export class SshFailure extends CommandError {}

// An ssh exit status of 255 is ssh's own failure, not the remote command's.
export const sshStatus = 255;

export const sshFailure = (host: Host, output: { stdout?: string; stderr: string }) =>
  new SshFailure(
    `Could not reach ${host.name} over SSH (${host.ssh}): ${output.stderr.trim() || "no output"}`,
    output.stdout,
    output.stderr,
  );

// A host reached over SSH: each operation is `ctrl host <verb>` there, which does it with the
// local adapter and prints one JSON object.
const remoteRunHost = (host: Host, env: NodeJS.ProcessEnv): RunHost => {
  // `fallback`, a shell command that prints the same JSON, answers when the host has no runtime
  // yet, as before its first run is prepared.
  // It runs without blocking this process, which may serve what the host's ctrl calls, as a
  // test's fake runner does.
  const ctrl = async <T>(
    args: string[],
    input?: string,
    timeout?: number,
    fallback?: string,
  ): Promise<T> => {
    const command = ctrlOn(host, args, fallback);
    const result = await runAsync("ssh", ["-o", "BatchMode=yes", host.ssh!, command], {
      env,
      input,
      timeout,
      allowFailure: true,
      stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
    });
    if (result.status === sshStatus) throw sshFailure(host, result);
    if (result.status !== 0) {
      const message = result.stderr.trim().replace(/^ctrl: /m, "");
      const failed = new CommandError(
        `ctrl ${args.slice(0, 2).join(" ")} on ${host.name} failed: ${message}`,
        result.stdout,
        result.stderr,
      );
      // The remote ctrl recorded its error in the run's folder there.
      failed.recordedOnHost = true;
      throw failed;
    }
    return JSON.parse(result.stdout.trim().split("\n").at(-1) ?? "") as T;
  };
  // Removes the Docker containers, volumes, and networks named with the run's DEV_NAME over SSH,
  // for a host whose runtime has no `host services`. Returns what it could not remove.
  const removeServicesOver = (runId: string): string[] => {
    const script = `dev=${quote(runFolder(host.runnerDir, runId).dev)}; [ -f "$dev" ] || exit 0
name=$(sed -n 's/.*"DEV_NAME" *: *"\\([^"]*\\)".*/\\1/p' "$dev" | head -1); [ -n "$name" ] || exit 0
for kind in container volume network; do
  case $kind in
    container) ids=$(docker ps -aq --filter "name=$name") || { echo "Listing the containers of $name failed"; continue; }; rm="docker rm -f";;
    volume) ids=$(docker volume ls -q --filter "name=$name") || { echo "Listing the volumes of $name failed"; continue; }; rm="docker volume rm -f";;
    network) ids=$(docker network ls -q --filter "name=$name") || { echo "Listing the networks of $name failed"; continue; }; rm="docker network rm";;
  esac
  [ -z "$ids" ] || $rm $ids >/dev/null 2>&1 || echo "Removing the \${kind}s of $name failed"
done`;
    const result = run("ssh", ["-o", "BatchMode=yes", host.ssh!, `sh -c ${quote(script)}`], {
      env,
      allowFailure: true,
      timeout: 60_000,
    });
    if (result.status === sshStatus) throw sshFailure(host, result);
    return result.stdout.split("\n").filter(Boolean);
  };
  return {
    ...host,
    call: async (runId, method, path, body, timeoutMs) => {
      const answer = await ctrl<RunnerAnswer | { unreachable: string }>(
        ["host", "call", runId, method, path],
        body === undefined ? "" : JSON.stringify(body),
        timeoutMs,
      );
      if ("unreachable" in answer) throw unreachable(host, runId, answer.unreachable);
      return answer;
    },
    herdrCli: (args) =>
      run("herdr", ["--machine", host.herdr!, ...args], {
        env,
        allowFailure: true,
        timeout: 30_000,
      }),
    shell: (script) =>
      run("ssh", ["-o", "BatchMode=yes", host.ssh!, `sh -c ${quote(script)}`], {
        env,
        allowFailure: true,
        timeout: 60_000,
      }),
    // Asked before the host has any runtime, so with a shell fallback for that case.
    dockerUp: async () => {
      const fallback = `if docker info >/dev/null 2>&1; then echo '{"up":true}'; else echo '{"up":false}'; fi`;
      return (await ctrl<{ up: boolean }>(["host", "docker"], undefined, undefined, fallback)).up;
    },
    // Listed by the shell, not by the host's ctrl, which may be a runtime older than this verb.
    activeRuns: async () => {
      const script = `for d in ${quote(host.runnerDir)}/*/; do [ -d "$d" ] && basename "$d"; done; true`;
      const result = run("ssh", ["-o", "BatchMode=yes", host.ssh!, `sh -c ${quote(script)}`], {
        env,
        allowFailure: true,
      });
      if (result.status !== 0) throw sshFailure(host, result);
      return result.stdout.split("\n").filter(isRunFolder).sort();
    },
    previewUp: async () => {
      const fallback = `pid=$(sed -n 3p ${quote(previewLinkFile(host.runnerDir))} 2>/dev/null); if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then echo '{"up":true}'; else echo '{"up":false}'; fi`;
      return (await ctrl<{ up: boolean }>(["host", "preview"], undefined, undefined, fallback)).up;
    },
    startFailure: async (runId) =>
      (await ctrl<{ failure?: string }>(["host", "failure", runId])).failure,
    waitForRunner: async (runId, seconds) =>
      (await ctrl<{ up: boolean }>(["host", "wait", runId, String(seconds)])).up,
    removeServices: async (runId) =>
      (await ctrl<{ failures: string[] }>(["host", "services", runId])).failures,
    stop: async (runId, container) => {
      // A run whose folder is gone is stopped already.
      const gone = (failures: boolean) =>
        `echo '{"stopped":true${failures ? ',"failures":[]' : ""}}'`;
      // Services first, with the folder left, so a failure can be retried.
      try {
        const failed = (
          await ctrl<{ failures: string[] }>(
            ["host", "services", runId],
            undefined,
            undefined,
            `echo '{"failures":[]}'`,
          )
        ).failures;
        if (failed.length > 0) return failed;
      } catch (error) {
        if (error instanceof SshFailure) throw error;
        // A runtime that predates the verb: remove the services from here, by the run's DEV_NAME,
        // before its stop deletes the folder that names them.
        const failed = removeServicesOver(runId);
        if (failed.length > 0) return failed;
      }
      const args = ["host", "stop", runId, ...(container ? [container] : [])];
      // A host whose runtime predates service removal reports no failures.
      const failures =
        (await ctrl<{ failures?: string[] }>(args, undefined, undefined, gone(true))).failures ??
        [];
      return failures;
    },
    spans: async (runId) =>
      (
        await ctrl<{ spans: unknown[] }>(
          ["host", "spans", runId],
          undefined,
          undefined,
          `echo '{"spans":[]}'`,
        )
      ).spans.flatMap((line) => parseSpans(line)),
    logs: async (runId) => {
      const args = ["host", "logs", runId];
      return (
        await ctrl<{ files: { path: string; text: string }[] }>(args, undefined, logsDeadlineMs)
      ).files;
    },
    workerdLog: async (runId) =>
      (await ctrl<{ log: string }>(["host", "workerd-log", runId], undefined, 60_000)).log,
    prepareRuntime: async (runId, pick) => {
      const result = run(
        "ssh",
        [
          "-o",
          "BatchMode=yes",
          host.ssh!,
          `bash ${prepareArgs(host.runnerDir, runId, pick).map(quote).join(" ")}`,
        ],
        {
          env,
          stdio: ["ignore", "pipe", onTerminal() ? "inherit" : "pipe"],
          allowFailure: true,
        },
      );
      if (result.status === sshStatus) throw sshFailure(host, result);
      if (result.status !== 0) {
        throw new CommandError(
          `Preparing the runtime ${pick.commit.slice(0, 7)} on ${host.name} failed: ${result.stderr.trim() || `exited ${result.status}`}`,
          result.stdout,
          result.stderr,
        );
      }
      return runtimeOf(host, runId, result.stdout);
    },
    saveBase: (runId, commit, pack) => {
      const script = `sh -c ${quote(saveBaseScript)} sh ${quote(runFolder(host.runnerDir, runId).dir)} ${quote(commit)}`;
      const result = run("ssh", ["-o", "BatchMode=yes", host.ssh!, script], {
        env,
        input: pack.toString("base64"),
        allowFailure: true,
      });
      if (result.status === sshStatus) throw sshFailure(host, result);
      if (result.status !== 0) {
        throw new CommandError(
          `Saving the base commit on ${host.name} failed: ${result.stderr.trim() || `exited ${result.status}`}`,
          result.stdout,
          result.stderr,
        );
      }
    },
    saveSecret: (name, value) => {
      const saved = run(
        "ssh",
        ["-o", "BatchMode=yes", host.ssh!, ctrlOn(host, ["secrets", "set", name])],
        {
          env,
          input: value,
          allowFailure: true,
        },
      );
      if (saved.status !== 0) {
        throw new CommandError(
          `Saving ${name} on ${host.name} failed: ${saved.stderr.trim()}`,
          saved.stdout,
          saved.stderr,
        );
      }
    },
    mux: herdr(env, host.herdr),
  };
};

export const runHost = (host: Host, env: NodeJS.ProcessEnv): RunHost =>
  host.ssh ? remoteRunHost(host, env) : localRunHost(host, env);

// A run's runner as the run tab and `ctrl run answer` use it.
export const runClient = (host: RunHost, runId: string): RunClient => ({
  view: async (after) => {
    const result = await host.call(runId, "GET", `/runs/${runId}?after=${after}`);
    if (result.status !== 200) {
      throw new Error(String(result.body.error ?? `The runner answered ${result.status}.`));
    }
    return result.body as unknown as RunView;
  },
  answer: (answer) => host.call(runId, "POST", `/runs/${runId}/answers`, answer),
});

// Saves a Codex login the run's runner refreshed. Codex's refresh token rotates, so the next
// run must start from it.
export const saveCodexLogin = async (host: RunHost, runId: string) => {
  const login = await host.call(runId, "GET", "/codex-login");
  if (login.status !== 200 || login.body.changed !== true) return false;
  noteSecret("CODEX_AUTH_JSON", String(login.body.login));
  host.saveSecret("CODEX_AUTH_JSON", String(login.body.login));
  return true;
};
