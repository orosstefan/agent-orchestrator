// What a run keeps on its host, all in one folder: <runner dir>/<run id>/, ~/.orchestrator by
// default. It holds workerd's sockets and config, the run's Durable Object and Workflow state,
// which outlive a workerd restart and a reboot so the run's history stays readable, and the
// process ID of its workerd. Paths are built as strings because a remote host's folder is not
// on this machine.
import { readdirSync, readFileSync, rmSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { runIdPattern } from "@orchestrator/run-protocol";
import { run, runAsync } from "./process.ts";

// The runner folder on a host whose home folder is `home`.
export const runnerDirFor = (home: string, env: NodeJS.ProcessEnv) =>
  env.OR_RUNNER_DIR?.trim() || `${home}/.orchestrator`;

// The runner's secrets on a host, sops-encrypted next to its runs. The creation rule for it is
// the .sops.yaml in the same folder.
export const secretsFileFor = (home: string, env: NodeJS.ProcessEnv) =>
  `${runnerDirFor(home, env)}/secrets.enc.env`;

// macOS keeps a unix socket's path, with its closing NUL, in 104 bytes.
export const maxSocketPath = 103;

export type RunFolder = {
  dir: string;
  // The whole runner API, for ctrl and the run's tabs.
  api: string;
  // The run's viewer only, which a browser reaches through a loopback bridge or the gateway.
  viewer: string;
  config: string;
  durableObjects: string;
  workflows: string;
  pid: string;
  // What workerd printed, kept for `ctrl close` to copy into the issue's telemetry folder.
  log: string;
  // Why the run's workerd tab failed to start the runner; present until the tab retries.
  failure: string;
  // The commit of the runtime the run was dispatched with.
  release: string;
  // The project's base snapshot, the pack dispatch submits for the sandbox, and its commit.
  pack: string;
  base: string;
  // A checkout of the project at the base commit, from the pack: what the run's machine builds
  // the project's dev container from.
  project: string;
  // The run's DEV_NAME and DEV_PORT_BASE, kept across workerd restarts.
  dev: string;
};

// The run's device preview socket, which only a run whose job has a preview gets: workerd serves
// the declared sandbox port on it, and the run tab bridges it to the host's Tailscale address.
export const previewSocket = (folder: Pick<RunFolder, "dir">) => `${folder.dir}/preview.sock`;

export const runFolder = (runnerDir: string, runId: string): RunFolder => {
  if (!runIdPattern.test(runId)) throw new Error(`Not a run ID: ${runId}`);
  const dir = `${runnerDir}/${runId}`;
  const folder = {
    dir,
    api: `${dir}/api.sock`,
    viewer: `${dir}/viewer.sock`,
    config: `${dir}/config.capnp`,
    durableObjects: `${dir}/do`,
    workflows: `${dir}/workflows`,
    pid: `${dir}/workerd.pid`,
    log: `${dir}/workerd.log`,
    failure: `${dir}/start-failure`,
    release: `${dir}/release`,
    pack: `${dir}/base.pack`,
    base: `${dir}/base`,
    project: `${dir}/project`,
    dev: `${dir}/dev.json`,
  };
  if (Buffer.byteLength(folder.viewer) > maxSocketPath) {
    throw new Error(
      `The run's socket path ${folder.viewer} is longer than ${maxSocketPath} bytes. Set OR_RUNNER_DIR to a shorter folder.`,
    );
  }
  return folder;
};

// The runner folder's own folders, which are never runs: the projects' development keys.
export const notRuns = ["project-secrets"];

// Whether a folder in the runner folder is a run's.
export const isRunFolder = (name: string) => runIdPattern.test(name) && !notRuns.includes(name);

// The runs on a host: the run folders in its runner folder, which exist from the dispatch's
// runtime preparation until ctrl close removes them.
export const activeRunIds = (runnerDir: string): string[] => {
  try {
    return readdirSync(runnerDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && isRunFolder(entry.name))
      .map((entry) => entry.name)
      .sort();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
};

// While the host's preview gateway runs, the origin it serves viewers on, for the run tabs.
export const previewLinkFile = (runnerDir: string) => `${runnerDir}/preview.url`;

// ---- Serving a run ----

// A run's device preview port: the last of its DEV_PORT_BASE block of 20, which the project's
// initializeCommand services, counting up from DEV_PORT_BASE, never reach.
export const previewPort = (devPortBase: number | string) => Number(devPortBase) + 19;

// This host's Tailscale IPv4 address from `tailscale ip -4`, or undefined when Tailscale is not
// running or prints no address in Tailscale's range (100.64.0.0/10): nothing else is ever served.
export const tailscaleIPv4 = (env: NodeJS.ProcessEnv): string | undefined => {
  // A host without the tailscale executable is a host without Tailscale running.
  let printed: ReturnType<typeof run>;
  try {
    printed = run("tailscale", ["ip", "-4"], { env, allowFailure: true });
  } catch {
    return undefined;
  }
  if (printed.status !== 0) return undefined;
  const address = printed.stdout.split("\n")[0]?.trim() ?? "";
  const parts = address.split(".").map(Number);
  const valid =
    /^\d{1,3}(\.\d{1,3}){3}$/.test(address) && parts.every((part) => part >= 0 && part <= 255);
  return valid && parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127 ? address : undefined;
};

export const startTailscale = "tailscale up";

// This host's MagicDNS name from `tailscale status --json` (Self.DNSName without the trailing
// dot), or undefined when Tailscale does not name one.
export const tailscaleDnsName = (env: NodeJS.ProcessEnv): string | undefined => {
  try {
    const printed = run("tailscale", ["status", "--json"], {
      env,
      allowFailure: true,
    });
    if (printed.status !== 0) return undefined;
    const name = (JSON.parse(printed.stdout || "{}") as { Self?: { DNSName?: string } }).Self
      ?.DNSName;
    return name?.replace(/\.$/, "") || undefined;
  } catch {
    return undefined;
  }
};

export const enableHttpsCertificates =
  "Turn on HTTPS certificates in the Tailscale admin console's DNS settings (https://login.tailscale.com/admin/dns, section HTTPS Certificates).";

// The certificate and private key for `name`, which `tailscale cert` prints to its output, so the
// key stays in this process's memory and never reaches a file. Tailscale caches and renews them.
export const tailscaleCertificate = async (
  env: NodeJS.ProcessEnv,
  name: string,
): Promise<{ cert: string; key: string }> => {
  let printed: Awaited<ReturnType<typeof runAsync>>;
  try {
    printed = await runAsync("tailscale", ["cert", "--cert-file", "-", "--key-file", "-", name], {
      env,
      allowFailure: true,
    });
  } catch (error) {
    throw new Error(`could not run tailscale cert: ${(error as Error).message}`);
  }
  if (printed.status !== 0) {
    const reason = printed.stderr.trim().split("\n").at(-1) ?? "";
    throw new Error(
      `Tailscale cannot issue a certificate for ${name} (${reason}). ${enableHttpsCertificates}`,
    );
  }
  const blocks = printed.stdout.match(/-----BEGIN ([A-Z ]+)-----[\s\S]*?-----END \1-----/g) ?? [];
  const key = blocks.find((block) => block.includes("PRIVATE KEY"));
  const cert = blocks.filter((block) => !block.includes("PRIVATE KEY")).join("\n");
  if (!key || !cert) {
    throw new Error(
      `tailscale cert printed no certificate and key for ${name}. ${enableHttpsCertificates}`,
    );
  }
  return { cert, key };
};

// Whether the Tailscale peer at `address` belongs to the person who owns this host in Tailscale:
// the preview serves one person's devices, not every device the tailnet's policy lets reach the
// host. Reads `tailscale status --json` for the owner's login and `tailscale whois --json` for the
// peer's. Anything unreadable, or a peer that is not the owner's, is refused.
export const isOwnersDevice = async (
  env: NodeJS.ProcessEnv,
  address: string | undefined,
): Promise<boolean> => {
  if (!address) return false;
  // The CLI takes --json before whois's address, and after status.
  const json = async (args: string[], flagFirst = false) => {
    const [command, ...rest] = args;
    const printed = await runAsync(
      "tailscale",
      flagFirst ? [command, "--json", ...rest] : [...args, "--json"],
      {
        env,
        allowFailure: true,
      },
    );
    if (printed.status !== 0) return undefined;
    return JSON.parse(printed.stdout || "{}") as Record<string, any>;
  };
  try {
    const status = await json(["status"]);
    const userId = status?.Self?.UserID;
    const owner = userId === undefined ? undefined : status?.User?.[userId]?.LoginName;
    // An IPv4-mapped IPv6 address, as node reports an IPv4 peer, is the IPv4 address.
    const peer = await json(["whois", address.replace(/^::ffff:/, "")], true);
    const login = peer?.UserProfile?.LoginName;
    return typeof owner === "string" && owner !== "" && login === owner;
  } catch {
    return false;
  }
};

// The run's workerd config from the runner's template: its sockets in the run's folder, the
// host's Docker socket, and the Worker copied next to it, so the run keeps the Worker it
// started with.
// `image` is the sandbox's: the orchestrator's own, or the project's dev container built on it.
export const workerdConfig = (
  template: string,
  folder: RunFolder,
  dockerSocket: string,
  image = "or-runner-sandbox:local",
  // A run with a device preview also gets preview.sock.
  preview = false,
) => {
  let config = template;
  const replace = (from: string, to: string) => {
    if (!config.includes(from)) throw new Error(`The runner's config no longer contains ${from}.`);
    config = config.replaceAll(from, to);
  };
  replace("@RUN_DIR@", folder.dir);
  replace('"unix:@DOCKER_SOCKET@"', `"unix:${dockerSocket.replace(/^unix:\/\//, "")}"`);
  replace('embed "../dist/worker.js"', 'embed "worker.js"');
  replace('image = "or-runner-sandbox:local"', `image = "${image}"`);
  // The template holds the preview socket's place as a comment, which stays one without a preview.
  // workerd marks its requests x-or-socket: preview and names the run in x-or-run.
  if (preview) {
    const marker = "# @PREVIEW_SOCKET@";
    if (!config.includes(marker)) {
      throw new Error("The runner's config no longer contains @PREVIEW_SOCKET@.");
    }
    const runId = folder.dir.slice(folder.dir.lastIndexOf("/") + 1);
    config = config.replace(
      marker,
      `(name = "preview", address = "unix:${previewSocket(folder)}", service = "runner",
      http = (injectRequestHeaders = [
        (name = "x-or-socket", value = "preview"),
        (name = "x-or-run", value = "${runId}"),
      ])),`,
    );
  }
  return config;
};

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

// Stops a run's workerd by the process ID it recorded, waits for it to exit, and removes the
// run's folder. It checks the process is a workerd, in case the ID was reused after a reboot.
export const stopRun = async (folder: RunFolder) => {
  let pid = 0;
  try {
    pid = Number(readFileSync(folder.pid, "utf8").trim());
  } catch {}
  const command = pid
    ? run("ps", ["-p", String(pid), "-o", "command="], { allowFailure: true }).stdout
    : "";
  if (pid && command?.includes("workerd")) {
    process.kill(pid, "SIGTERM");
    for (let i = 0; i < 50 && alive(pid); i += 1) await sleep(100);
    if (alive(pid)) process.kill(pid, "SIGKILL");
  }
  rmSync(folder.dir, { recursive: true, force: true });
};

// Leaves the project's base snapshot in the run's folder on a host, from the pack on stdin in
// base64: plain sh, so a host whose runtime is older than this ctrl takes it too. Run with
// <run folder> <commit>.
export const saveBaseScript = `set -eu
mkdir -p "$1"
base64 -d > "$1/base.pack.tmp"
mv "$1/base.pack.tmp" "$1/base.pack"
printf '%s\\n' "$2" > "$1/base"`;
