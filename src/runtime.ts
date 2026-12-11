// The runtime a run executes on: the orchestrator's main branch as GitHub has it, never the orchestrator
// folder's current branch or edits, built as the flake's self-contained `runtime` package. Orchestrator
// changes land on staging, and staging becomes main after ctrl check --all, so a merged runner
// change reaches runs only once it has passed the integration suite. At dispatch the Mac picks
// the commit; the run's host builds that commit's package with Nix and links it from the run's
// folder, which keeps it from Nix's garbage collection for as long as the run exists. Every tab,
// the runner, and every `ctrl host` verb for the run runs that package's ctrl.
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { fetchBranch, originRepo } from "./github.ts";
import { runFolder, secretsFileFor } from "./run-host.ts";
import { run } from "./process.ts";
import { noteSecret } from "./telemetry.ts";

export const releaseBranch = "main";

// A run's runtime: the package's folder, through the link in the run's folder, and its commit.
export type Runtime = { dir: string; commit: string };

// Where a run links its runtime package.
export const runtimeLinkFor = (runnerDir: string, runId: string) =>
  `${runFolder(runnerDir, runId).dir}/runtime`;

// The commit of the runtime a run was dispatched with, recorded in its folder.
export const recordedCommit = (runnerDir: string, runId: string): string | undefined => {
  try {
    return readFileSync(runFolder(runnerDir, runId).release, "utf8").trim() || undefined;
  } catch {
    return undefined;
  }
};

// What the Mac picks at dispatch: a commit of the orchestrator's main on GitHub, the GitHub repository
// it is fetched from, and the nixpkgs revision its flake.lock locks. A host with nothing but Nix
// uses that revision for sops, which decrypts the token the fetch needs.
export type RuntimePick = { repo: string; commit: string; nixpkgs: string };

export const pickRuntime = (
  orchestrator: string,
  env: NodeJS.ProcessEnv,
  token: string,
): RuntimePick => {
  const repo = originRepo(orchestrator, env);
  const commit = fetchBranch(orchestrator, env, repo, releaseBranch, token);
  const lock = JSON.parse(
    run("git", ["show", `${commit}:flake.lock`], {
      cwd: orchestrator,
      env,
      what: "Reading flake.lock",
    }).stdout,
  ) as { nodes?: { nixpkgs?: { locked?: { rev?: string } } } };
  const nixpkgs = lock.nodes?.nixpkgs?.locked?.rev;
  if (!nixpkgs) throw new Error(`flake.lock at ${commit.slice(0, 7)} locks no nixpkgs revision.`);
  return { repo, commit, nixpkgs };
};

// The fixed command that prepares a run's runtime on a host that has only Nix, run by bash with
// <runner dir> <run id> <repo> <commit> <nixpkgs>. A run whose runtime is linked keeps it.
// Otherwise sops, from that nixpkgs revision, decrypts GITHUB_TOKEN from
// <runner dir>/secrets.enc.env, and `nix build` builds the flake's runtime package at exactly that
// commit of the GitHub repository, linked from the run's folder. The token reaches Nix through
// NIX_CONFIG, never a command line, while the repository is private. It records the commit in the
// run's folder and prints it.
export const prepareScript = String.raw`set -euo pipefail
runner=$1 runid=$2 repo=$3 commit=$4 nixpkgs=$5
export SOPS_AGE_KEY_FILE="${"$"}{SOPS_AGE_KEY_FILE:-$HOME/.config/sops/age/keys.txt}"
link=$runner/$runid/runtime
recorded=$(cat "$runner/$runid/release" 2>/dev/null || true)
if [ -n "$recorded" ] && [ -x "$link/bin/ctrl" ]; then
  printf '%s\n' "$recorded"
  exit 0
fi
mkdir -p "$runner/$runid"
token=$(nix shell "nixpkgs/$nixpkgs#sops" --command sops decrypt --extract '["GITHUB_TOKEN"]' "$runner/secrets.enc.env")
NIX_CONFIG="access-tokens = github.com=$token" nix build "github:$repo/$commit#runtime" --out-link "$link" >&2
printf '%s\n' "$commit" > "$runner/$runid/release"
printf '%s\n' "$commit"
`;

export const prepareArgs = (runnerDir: string, runId: string, pick: RuntimePick) => [
  "-c",
  prepareScript,
  "prepare",
  runnerDir,
  runId,
  pick.repo,
  pick.commit,
  pick.nixpkgs,
];

// One runner secret from the runner folder's secrets.enc.env, or undefined when it is not stored.
export const runnerSecret = (name: string, env: NodeJS.ProcessEnv) => {
  const file = secretsFileFor(env.HOME?.trim() || homedir(), env);
  const result = run("sops", ["decrypt", "--extract", `["${name}"]`, file], {
    env,
    allowFailure: true,
  });
  if (result.status !== 0 || !result.stdout) return undefined;
  // Telemetry redacts it from every span this process writes.
  noteSecret(name, result.stdout);
  return result.stdout;
};

// The runner's GitHub token. ctrl never uses the user's own credentials here, so a missing token
// is an error.
export const runnerToken = (env: NodeJS.ProcessEnv) => {
  const token = runnerSecret("GITHUB_TOKEN", env);
  if (!token) {
    throw new Error(
      "GITHUB_TOKEN is not stored on this machine. Store it with ctrl secrets set GITHUB_TOKEN.",
    );
  }
  return token;
};
