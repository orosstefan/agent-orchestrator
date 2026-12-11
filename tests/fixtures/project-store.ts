// The project seam: todo-app, a git repository whose origin looks like GitHub but is a local bare
// repository, with its own Beads store on a staging branch, and the helpers that draft, approve,
// and read its issues.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { beforeAll, expect } from "vitest";
import { approve } from "../../src/commands/approve.ts";
import { draft } from "../../src/commands/draft.ts";
import { ensureRunStatuses } from "../../src/projects.ts";
import type { World } from "./world.ts";

const brief = {
  project: "todo-app",
  goal: "Track when work finished.",
  scope: "Store and show the completion time.",
  acceptanceCriteria: ["Completing a task stores its completion time."],
};

// Runs `step` on each item, one after another, as drafts in one store must be saved.
export const inOrder = async <T, R>(items: T[], step: (item: T) => Promise<R>) => {
  const results: R[] = [];
  for (const item of items) results.push(await step(item));
  return results;
};

export const projectStore = <W extends World>(w: W) => {
  Object.assign(w.commands, { draft, approve });
  const t = Object.assign(w, {
    store: "",
    bd: (args: string[]) => t.sh(t.store, "bd", args),
    // Saves a draft issue in the project's store, and returns its ID.
    draft: async (data: object) => {
      const result = await t.ctrl(["draft", "-"], { input: JSON.stringify({ ...brief, ...data }) });
      expect(result.status, result.stderr).toBe(0);
      return JSON.parse(result.stdout).id as string;
    },
    approve: async (id: string) =>
      expect((await t.ctrl(["approve", "todo-app", id], { input: "y\n" })).status).toBe(0),
    issue: (id: string) =>
      JSON.parse(t.bd(["show", id, "--json"]))[0] as {
        status: string;
        metadata?: Record<string, string>;
      },
    // Commits and pushes a file on the project's staging branch.
    commit: (path: string, content: string) => {
      writeFileSync(join(t.store, path), content);
      t.sh(t.store, "git", ["add", path]);
      t.sh(t.store, "git", ["commit", "-q", "-m", path]);
      t.sh(t.store, "git", ["push", "-q", "origin", "staging"]);
    },
  });

  beforeAll(() => {
    t.store = join(t.root, "todo-app");
    const { root, store, sh } = t;
    mkdirSync(store);
    const bare = join(root, "origin.git");
    sh(root, "git", ["init", "-q", "--bare", "-b", "main", bare]);
    sh(store, "git", ["init", "-q", "-b", "main"]);
    sh(store, "git", ["config", "user.name", "Test"]);
    sh(store, "git", ["config", "user.email", "test@example.test"]);
    sh(store, "git", [
      "config",
      `url.${bare}.insteadOf`,
      "https://github.com/sample-owner/todo-app.git",
    ]);
    sh(store, "git", ["remote", "add", "origin", "https://github.com/sample-owner/todo-app.git"]);
    writeFileSync(join(store, "README.md"), "# Todo\n");
    sh(store, "git", ["add", "README.md"]);
    sh(store, "git", ["commit", "-q", "-m", "init"]);
    sh(store, "git", ["push", "-q", "origin", "main"]);
    t.bd(["init", "--prefix=todo", "--skip-hooks", "--skip-agents", "--quiet"]);
    // As after an earlier dispatch: tests set ctrl's statuses on issues directly.
    ensureRunStatuses({ name: "todo-app", cwd: store, env: t.env });
    // bd init commits its files; origin must have the base the runner starts from.
    sh(store, "git", ["switch", "--quiet", "-c", "staging"]);
    sh(store, "git", ["push", "-q", "origin", "staging"]);
    // bd init starts Dolt: the config's limit, for a loaded machine, applies.
  });

  return t;
};
