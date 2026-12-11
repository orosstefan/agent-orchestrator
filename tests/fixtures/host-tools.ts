// The host tools seam: fake pnpm, docker, nix, and sops on PATH, each recording its calls in the
// world's calls.log. nix build links a runtime package whose ctrl is this checkout's; sops
// decrypts the runner folder's secrets to test values.
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { beforeAll, beforeEach } from "vitest";
import { fakeTool } from "../fakes.ts";
import { cli, type World } from "./world.ts";

// A runtime package's ctrl: this checkout's, run as the package's wrapper runs it.
const runtimeCtrl = `#!/bin/bash\nunset CTRL_ROOT\nexec "${process.execPath}" "${cli}" "$@"\n`;

// nix: shell runs its command with the tools already on PATH; build links a runtime package and
// records the access token Nix was given.
const nixScript = (bin: string) => `#!/bin/bash
echo "nix $*" >> "${join(bin, "calls.log")}"
# nix shell <installables> --command <command…>: the tools are already on PATH here.
if [ "$1" = shell ]; then shift; while [ "$1" != --command ]; do shift; done; shift; exec "$@"; fi
if [ "$1" = build ]; then
  [ -n "\${NIX_BUILD_FAIL:-}" ] && { echo "error: $NIX_BUILD_FAIL" >&2; exit 1; }
  echo "$NIX_CONFIG" >> "${join(bin, "nix-config.log")}"
  while [ "$1" != --out-link ]; do shift; done
  mkdir -p "$2/bin" && printf '%s' '${runtimeCtrl}' > "$2/bin/ctrl" && chmod +x "$2/bin/ctrl"
  exit 0
fi
exit 1
`;

export const hostTools = <W extends World>(w: W) => {
  const t = Object.assign(w, {
    // Puts the fake nix in a home's profile: bash puts $HOME/.nix-profile/bin ahead of the
    // inherited PATH.
    installNix: (home: string) => {
      const dir = join(home, ".nix-profile", "bin");
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "nix"), nixScript(t.bin), { mode: 0o755 });
    },
    // The commits of the runtimes the host's run folders link, by run.
    runtimes: () =>
      Object.fromEntries(
        readdirSync(t.runnerDir)
          .filter((runId) => existsSync(join(t.runnerDir, runId, "runtime", "bin", "ctrl")))
          .map((runId) => [
            runId,
            readFileSync(join(t.runnerDir, runId, "release"), "utf8").trim(),
          ]),
      ),
    // Links a runtime in a run's folder, as dispatch's preparation does, without dispatching.
    installRuntime: (runId: string, commit = "e".repeat(40)) => {
      const dir = join(t.runnerDir, runId, "runtime", "bin");
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "ctrl"), runtimeCtrl, { mode: 0o755 });
      writeFileSync(join(t.runnerDir, runId, "release"), `${commit}\n`);
    },
  });

  beforeAll(() => {
    const { bin } = t;
    // The runner folder's secrets, which the fake sops decrypts.
    writeFileSync(join(t.runnerDir, "secrets.enc.env"), "encrypted\n");
    fakeTool(bin, "pnpm");
    fakeTool(bin, "docker", '[ -n "${DOCKER_DOWN:-}" ] && [ "$1" = info ] && exit 1; exit 0');
    writeFileSync(join(bin, "nix"), nixScript(bin), { mode: 0o755 });
    t.installNix(t.home());
    // The runner's GitHub token, as sops would decrypt it from secrets.enc.env.
    fakeTool(
      bin,
      "sops",
      // A secret's value from --extract: NO_TOKEN leaves the GitHub token out, NO_SECRETS the Codex
      // login, and EMPTY_SECRET stores an empty Claude token. A whole-file decrypt prints nothing,
      // and a value set is kept in sops.stdin.
      `case "$*" in set*) cat > "${join(bin, "sops.stdin")}" ;; esac; case "$*" in *extract*) [ -n "\${NO_TOKEN:-}" ] && case "$*" in *GITHUB_TOKEN*) exit 1;; esac; [ -n "\${NO_SECRETS:-}" ] && case "$*" in *CODEX_AUTH_JSON*) exit 1;; esac; [ -n "\${EMPTY_SECRET:-}" ] && case "$*" in *CLAUDE_CODE*) exit 0;; esac; printf test-github-token ;; esac`,
    );
  });

  beforeEach(() => {
    rmSync(join(t.bin, "calls.log"), { force: true });
    rmSync(join(t.bin, "nix-config.log"), { force: true });
  });

  return t;
};
