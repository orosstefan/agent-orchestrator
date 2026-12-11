// `ctrl host check`: whether a host can run a runner, checked from the Mac before dispatch creates
// anything. Every failed check says what is wrong and how to fix it, so one run of the command
// lists everything missing.
import { quote, type RunHost } from "./host.ts";
import { run } from "./process.ts";

export type HostCheck = {
  name: string;
  ok: boolean;
  problem?: string;
  fix?: string;
};

export const requiredSecrets = ["GITHUB_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN", "CODEX_AUTH_JSON"];

// Free space the runner folder needs, in GB. OR_MIN_FREE_GB overrides it for tests.
export const minFreeGb = (env: NodeJS.ProcessEnv) => {
  const set = Number(env.OR_MIN_FREE_GB);
  return env.OR_MIN_FREE_GB?.trim() && Number.isFinite(set) && set >= 0 ? set : 20;
};

// Herdr versions match when their major and minor numbers do; a patch release may differ.
export const herdrVersionsMatch = (a: string, b: string) => {
  const parts = (version: string) => /(\d+)\.(\d+)/.exec(version)?.slice(1, 3).join(".");
  const left = parts(a);
  return left !== undefined && left === parts(b);
};

const pass = (name: string): HostCheck => ({ name, ok: true });
const fail = (name: string, problem: string, fix: string): HostCheck => ({
  name,
  ok: false,
  problem,
  fix,
});

// What `herdr status server --json` says: the running server's version (top level, null when no
// server runs), through the saved machine for a remote host. A herdr that cannot run is a failure
// with the reason, never a thrown error.
export type HerdrServer =
  | { state: "running"; version: string }
  | { state: "stopped" }
  | { state: "failed"; detail: string };

export const parseServerStatus = (text: string): HerdrServer => {
  try {
    const value = JSON.parse(text) as Record<string, unknown>;
    const body = (
      value.result && typeof value.result === "object" ? value.result : value
    ) as Record<string, unknown>;
    if (typeof body.version === "string" && body.running !== false) {
      return { state: "running", version: body.version };
    }
    if (body.running === false || body.version === null) return { state: "stopped" };
  } catch {}
  return { state: "failed", detail: "its status output could not be read" };
};

const herdrServer = (host: Pick<RunHost, "herdrCli">): HerdrServer => {
  try {
    const status = host.herdrCli(["status", "server", "--json"]);
    if (status.status !== 0) {
      return {
        state: "failed",
        detail: status.stderr.trim().split("\n").at(-1) || `exit ${status.status}`,
      };
    }
    return parseServerStatus(status.stdout);
  } catch (error) {
    return { state: "failed", detail: (error as Error).message };
  }
};

// SSH to a host failed before any other check could run.
export const sshUnreachable = (name: string, target: string, detail: string): HostCheck =>
  fail(
    "ssh",
    `Could not reach ${name} over SSH without prompts (${target}): ${detail || "no output"}`,
    `Make \`ssh -o BatchMode=yes ${target}\` work: start the machine and its SSH server, and add this machine's key to its authorized_keys.`,
  );

// The host could not be resolved at all, as when herdr is missing here or the machine is unsaved.
export const unresolvedHost = (name: string, detail: string): HostCheck =>
  fail(
    "host",
    `${name} could not be resolved: ${detail}`,
    "Install Herdr here, and save the machine with `herdr machine add` (see `herdr machine list`).",
  );

// What dispatch and \`ctrl host check\` print when checks fail.
export const notReady = (name: string, checks: HostCheck[]) =>
  `${name} is not ready to run a runner:\n${describeFailures(checks).join("\n")}`;

// `macHerdrVersion` is the Herdr version on this machine, undefined when it cannot be read.
export const checkHost = async (
  host: RunHost,
  macHerdrVersion: string | undefined,
  env: NodeJS.ProcessEnv,
): Promise<HostCheck[]> => {
  const checks: HostCheck[] = [];
  const sh = (script: string) => {
    try {
      return host.shell(script);
    } catch (error) {
      return { status: 255, stdout: "", stderr: (error as Error).message };
    }
  };
  const where = host.name;

  if (host.ssh) {
    const reached = sh("true");
    if (reached.status === 255) {
      checks.push(sshUnreachable(where, host.ssh, reached.stderr.trim()));
      return checks;
    }
    checks.push(pass("ssh"));
  }

  checks.push(
    sh("command -v nix >/dev/null").status === 0
      ? pass("nix")
      : fail(
          "nix",
          `Nix is not on the PATH of a non-interactive SSH session on ${where}.`,
          `Install Nix on ${where}, and put it on the PATH that \`ssh ${host.ssh ?? where} 'command -v nix'\` sees (for example in ~/.zshenv or /etc/environment), as runtime preparation runs the same way.`,
        ),
  );

  let dockerUp = false;
  try {
    dockerUp = await host.dockerUp();
  } catch {}
  checks.push(
    dockerUp
      ? pass("docker")
      : fail("docker", `Docker isn't running on ${where}.`, "Start it, then dispatch again."),
  );

  // The running server's own version, asked through the saved machine so its configured session
  // is the one checked, as every later `herdr --machine` command uses it.
  const status = herdrServer(host);
  if (status.state === "failed") {
    checks.push(
      fail(
        "herdr",
        `No Herdr server answers on ${where}: ${status.detail}`,
        host.herdr
          ? `Install Herdr ${macHerdrVersion ?? ""} on ${where} if it is missing, and start its server in the session saved for the machine (see \`herdr machine status ${host.herdr}\`).`
          : "Install Herdr here if it is missing, and start its server.",
      ),
    );
  } else if (status.state === "stopped") {
    checks.push(
      fail(
        "herdr",
        `The Herdr server on ${where} is not running.`,
        host.herdr
          ? `Start it on ${where}, in the session saved for the machine (see \`herdr machine status ${host.herdr}\`).`
          : "Start Herdr on this machine.",
      ),
    );
  } else if (macHerdrVersion === undefined) {
    checks.push(
      fail(
        "herdr",
        "The Herdr server on this machine is not running, or its version could not be read.",
        "Start Herdr on this machine.",
      ),
    );
  } else if (!herdrVersionsMatch(status.version, macHerdrVersion)) {
    checks.push(
      fail(
        "herdr",
        `The Herdr server on ${where} runs ${status.version}, which differs from this machine's server ${macHerdrVersion} in its major or minor version.`,
        `Update Herdr on ${where} to ${macHerdrVersion} (any patch release) and restart its server.`,
      ),
    );
  } else {
    checks.push(pass("herdr"));
  }

  // Only key names leave the host: each secret is decrypted there and tested, never printed.
  const file = `${host.runnerDir}/secrets.enc.env`;
  const checkNames = requiredSecrets.map((name) => quote(name)).join(" ");
  const decrypted = sh(
    [
      `f=${quote(file)}`,
      `[ -f "$f" ] || { echo "$f does not exist" >&2; exit 2; }`,
      `export SOPS_AGE_KEY_FILE="\${SOPS_AGE_KEY_FILE:-$HOME/.config/sops/age/keys.txt}"`,
      // The key's quotes are escaped for the shell: sops takes ["NAME"], not [NAME].
      `s() { if command -v sops >/dev/null 2>&1; then sops "$@"; else nix shell nixpkgs#sops --command sops "$@"; fi; }`,
      `s decrypt --input-type dotenv --output-type dotenv "$f" >/dev/null || exit 3`,
      `for n in ${checkNames}; do v=$(s decrypt --extract "[\\"$n\\"]" "$f" 2>/dev/null) && [ -n "$v" ] || echo "$n"; done`,
    ].join("; "),
  );
  const storeFix = [
    `On ${where}, create the age key at ~/.config/sops/age/keys.txt and the creation rule at ${host.runnerDir}/.sops.yaml with its public key (see the README's host setup).`,
    `Then run \`ctrl secrets set <NAME> --host ${where}\` from this machine for each missing secret; before ${where} has a run's runtime, it runs the script under Nix's sops and node.`,
  ].join(" ");
  // Ciphertext made for a key this host lacks cannot be extended: setting a secret needs the old
  // key too, so the fix is the old key back, or a new file.
  const recoverFix = `Restore the age key that ${file} was encrypted with at ~/.config/sops/age/keys.txt on ${where}. If it is lost, move the file aside (\`mv ${file} ${file}.lost\` on ${where}), then ${storeFix.charAt(0).toLowerCase()}${storeFix.slice(1)}`;
  if (decrypted.status !== 0) {
    checks.push(
      fail(
        "secrets",
        // A fixed message: SOPS's own error can quote a line of the file, secrets included.
        decrypted.status === 2
          ? `${file} on ${where} does not exist.`
          : `${file} on ${where} does not decrypt (the whole-file decrypt step failed; SOPS's output is not shown).`,
        decrypted.status === 2 ? storeFix : recoverFix,
      ),
    );
  } else {
    const missing = decrypted.stdout.split("\n").filter((name) => requiredSecrets.includes(name));
    checks.push(
      missing.length === 0
        ? pass("secrets")
        : fail("secrets", `${file} on ${where} lacks a value for ${missing.join(", ")}.`, storeFix),
    );
  }

  const needed = minFreeGb(env);
  const free = sh(
    `d=${quote(host.runnerDir)}; while [ ! -d "$d" ] && [ "$d" != / ]; do d=$(dirname "$d"); done; df -Pk "$d" | awk 'NR==2 {print $4}'`,
  );
  const freeGb = Number(free.stdout.trim()) / 1024 / 1024;
  checks.push(
    free.status === 0 && Number.isFinite(freeGb) && free.stdout.trim() !== "" && freeGb >= needed
      ? pass("disk")
      : fail(
          "disk",
          free.status === 0 && free.stdout.trim()
            ? `Only ${freeGb.toFixed(1)} GB are free for ${host.runnerDir} on ${where}; ${needed} GB are needed.`
            : `The free space for ${host.runnerDir} on ${where} could not be read.`,
          `Free at least ${needed} GB on the disk that holds ${host.runnerDir}.`,
        ),
  );
  return checks;
};

export const failures = (checks: HostCheck[]) => checks.filter((check) => !check.ok);

// The failures as lines, each with its fix.
export const describeFailures = (checks: HostCheck[]) =>
  failures(checks).map((check) => `- ${check.problem} ${check.fix}`);

// The version of the Herdr server running on this machine, undefined when none runs or it cannot
// be read.
export const macHerdrVersion = (env: NodeJS.ProcessEnv) => {
  try {
    const result = run("herdr", ["status", "server", "--json"], { env, allowFailure: true });
    const server = result.status === 0 ? parseServerStatus(result.stdout) : undefined;
    return server?.state === "running" ? server.version : undefined;
  } catch {
    return undefined;
  }
};
