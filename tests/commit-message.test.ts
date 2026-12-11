import { spawnSync } from "node:child_process";
import { copyFileSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

const repo = fileURLToPath(new URL("../", import.meta.url));

it("enforces Conventional Commits through Git's commit-msg hook", { timeout: 120_000 }, () => {
  const checkout = mkdtempSync(join(tmpdir(), "orchestrator-commit-message-"));
  const git = (args: string[]) => {
    const result = spawnSync("git", args, {
      cwd: checkout,
      env: { PATH: process.env.PATH, HOME: checkout, GIT_CONFIG_NOSYSTEM: "1" },
      encoding: "utf8",
      timeout: 60_000,
    });
    if (result.error) throw result.error;
    return result;
  };

  try {
    copyFileSync(join(repo, ".commitlintrc.json"), join(checkout, ".commitlintrc.json"));
    symlinkSync(join(repo, ".githooks"), join(checkout, ".githooks"), "dir");
    symlinkSync(join(repo, "node_modules"), join(checkout, "node_modules"), "dir");
    const init = git(["init", "-q"]);
    expect(init.status, init.stderr).toBe(0);

    const commit = [
      "-c",
      "core.hooksPath=.githooks",
      "-c",
      "user.name=Orchestrator Hook Test",
      "-c",
      "user.email=orchestrator-hook@example.invalid",
      "commit",
      "--allow-empty",
      "-m",
    ];
    const rejected = git([...commit, "add draft planning"]);
    expect(rejected.status).toBe(1);
    expect(`${rejected.stdout}${rejected.stderr}`).toContain("type-empty");
    expect(git(["rev-parse", "--verify", "HEAD"]).status).not.toBe(0);

    const accepted = git([...commit, "feat(beads): add draft planning"]);
    expect(accepted.status, accepted.stderr).toBe(0);
  } finally {
    rmSync(checkout, { recursive: true, force: true });
  }
});
