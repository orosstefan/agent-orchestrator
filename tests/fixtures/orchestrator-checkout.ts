// The orchestrator seam: a checkout whose origin looks like GitHub but is a local bare
// repository, where runner releases come from. Git's own config maps GitHub to it, so a host
// with nothing but Nix fetches it there too.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { beforeAll } from "vitest";
import type { World } from "./world.ts";

export const orchestratorCheckout = <W extends World>(w: W) => {
  const t = Object.assign(w, {
    orchestratorOrigin: () => join(t.root, "orchestrator-origin.git"),
    // Git's config, for a home of this world, that maps the orchestrator's GitHub URL here.
    orchestratorGitConfig: () =>
      `[url "${t.orchestratorOrigin()}"]\n\tinsteadOf = https://github.com/sample-owner/orchestrator.git\n`,
    // Moves the orchestrator's main on GitHub to a new commit, and returns it.
    moveMain: () => {
      writeFileSync(join(t.orchestrator(), "moved.txt"), `${Date.now()}${Math.random()}\n`);
      t.sh(t.orchestrator(), "git", ["add", "moved.txt"]);
      t.sh(t.orchestrator(), "git", ["commit", "-q", "-m", "move main"]);
      t.sh(t.orchestrator(), "git", ["push", "-q", "origin", "main"]);
      return t.sh(t.orchestrator(), "git", ["rev-parse", "HEAD"]);
    },
  });

  beforeAll(() => {
    const { root, sh } = t;
    const checkout = t.orchestrator();
    const origin = t.orchestratorOrigin();
    sh(root, "git", ["init", "-q", "--bare", "-b", "main", origin]);
    sh(root, "git", ["init", "-q", "-b", "main", checkout]);
    sh(checkout, "git", ["config", "user.name", "Test"]);
    sh(checkout, "git", ["config", "user.email", "test@example.test"]);
    sh(checkout, "git", [
      "remote",
      "add",
      "origin",
      "https://github.com/sample-owner/orchestrator.git",
    ]);
    writeFileSync(join(checkout, "package.json"), "{}\n");
    // What the Mac reads the nixpkgs revision from.
    writeFileSync(
      join(checkout, "flake.lock"),
      JSON.stringify({ nodes: { nixpkgs: { locked: { rev: "a".repeat(40) } } } }),
    );
    sh(checkout, "git", ["add", "package.json", "flake.lock"]);
    sh(checkout, "git", ["commit", "-q", "-m", "runner"]);
    sh(checkout, "git", ["push", "-q", origin, "main"]);
    sh(checkout, "git", [
      "config",
      `url.${origin}.insteadOf`,
      "https://github.com/sample-owner/orchestrator.git",
    ]);
    writeFileSync(join(t.home(), ".gitconfig"), t.orchestratorGitConfig());
  });

  return t;
};
