import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { issues } from "../src/commands/issues.ts";
import { projects } from "../src/commands/projects.ts";
import { runCtrl } from "./fixtures/in-process.ts";

const checkout = fileURLToPath(new URL("..", import.meta.url)).replace(/\/$/, "");

describe("ctrl projects", () => {
  let root: string;
  let env: NodeJS.ProcessEnv;

  // A folder with a Beads store, directly inside `parent`.
  const project = (parent: string, name: string) => {
    mkdirSync(join(parent, name, ".beads"), { recursive: true });
    writeFileSync(join(parent, name, ".beads", "metadata.json"), "{}");
    return join(parent, name);
  };

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "ctrl-projects-")));
    mkdirSync(join(root, "lab"));
    mkdirSync(join(root, "work"));
    env = {
      PATH: process.env.PATH,
      HOME: root,
      GIT_CONFIG_NOSYSTEM: "1",
      OR_PROJECT_ROOTS: "~/lab:~/work",
    };
  });

  afterEach(() => rmSync(root, { recursive: true, force: true }));

  const ctrl = (args: string[]) => runCtrl({ projects, issues }, args, { cwd: root, env });

  it("lists the folders with a store directly inside every root, by folder name", async () => {
    project(join(root, "lab"), "todo-app");
    project(join(root, "work"), "reading-list");
    // Not projects: no store, not a slug, or deeper than a root's own folders.
    mkdirSync(join(root, "lab", "notes"));
    project(join(root, "lab"), "Old Stuff");
    project(join(root, "lab", "notes"), "nested");
    const result = await ctrl(["projects"]);
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({
      roots: [join(root, "lab"), join(root, "work")],
      projects: [
        { project: "reading-list", workspace: join(root, "work", "reading-list"), store: true },
        { project: "todo-app", workspace: join(root, "lab", "todo-app"), store: true },
      ],
    });
  });

  it("refuses a project name that two roots hold, naming both paths", async () => {
    project(join(root, "lab"), "todo-app");
    project(join(root, "work"), "todo-app");
    for (const args of [["projects"], ["issues", "todo-app"]]) {
      const result = await ctrl(args);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain(
        `Project todo-app is in two project roots: ${join(root, "lab", "todo-app")} and ${join(root, "work", "todo-app")}.`,
      );
    }
  });

  it("names the known projects and the roots for an unknown project", async () => {
    project(join(root, "lab"), "todo-app");
    const result = await ctrl(["issues", "garden"]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(
      `Unknown project garden. Known projects: todo-app, in ${join(root, "lab")}, ${join(root, "work")}.`,
    );
  });

  it("defaults to the folder that holds the orchestrator checkout, which is a project too", async () => {
    delete env.OR_PROJECT_ROOTS;
    const result = await ctrl(["projects"]);
    expect(result.status, result.stderr).toBe(0);
    const listed = JSON.parse(result.stdout) as {
      roots: string[];
      projects: { project: string; workspace: string }[];
    };
    expect(listed.roots).toEqual([dirname(checkout)]);
    if (/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(basename(checkout))) {
      expect(listed.projects).toContainEqual(
        expect.objectContaining({ project: basename(checkout), workspace: checkout }),
      );
    }
  });

  it("follows the orchestrator checkout's folder name when the folder is renamed", async () => {
    // A copy of the discovery code in a checkout folder with another name.
    const renamed = join(root, "lab", "orchestrator");
    mkdirSync(join(renamed, "src"), { recursive: true });
    for (const file of ["projects.ts", "process.ts"]) {
      copyFileSync(join(checkout, "src", file), join(renamed, "src", file));
    }
    project(join(root, "lab"), "orchestrator");
    const { listProjects } = (await import(
      join(renamed, "src", "projects.ts")
    )) as typeof import("../src/projects.ts");
    expect(listProjects({ HOME: root })).toEqual({
      roots: [join(root, "lab")],
      projects: [{ project: "orchestrator", workspace: renamed, store: true }],
    });
  });

  describe("add", () => {
    const git = (cwd: string, ...args: string[]) =>
      spawnSync("git", args, { cwd, env, encoding: "utf8" });
    const repository = (parent: string, name: string) => {
      const cwd = join(parent, name);
      mkdirSync(cwd, { recursive: true });
      git(cwd, "init", "-q", "-b", "main");
      git(
        cwd,
        "-c",
        "user.name=T",
        "-c",
        "user.email=t@example.test",
        "commit",
        "-q",
        "--allow-empty",
        "-m",
        "init",
      );
      return cwd;
    };

    it("creates the store with the prefix and no Dolt remote, and lists the project", async () => {
      const cwd = repository(join(root, "lab"), "reading-list");
      const result = await ctrl(["projects", "add", "~/lab/reading-list", "--prefix", "RL"]);
      expect(result.status, result.stderr).toBe(0);
      const added = JSON.parse(result.stdout);
      expect(added).toMatchObject({ project: "reading-list", workspace: cwd, store: true });
      expect(added.commit).toMatch(/^[0-9a-f]{40} /);
      expect(existsSync(join(cwd, ".beads", "metadata.json"))).toBe(true);
      const remotes = spawnSync("bd", ["dolt", "remote", "list", "--json"], {
        cwd,
        env,
        encoding: "utf8",
      });
      expect(JSON.parse(remotes.stdout)).toEqual([]);
      const listed = JSON.parse((await ctrl(["projects"])).stdout);
      expect(listed.projects).toEqual([{ project: "reading-list", workspace: cwd, store: true }]);
      // Nothing is pushed: the repository has no remote at all.
      expect(git(cwd, "remote").stdout).toBe("");
    }, 30_000);

    it("refuses a folder outside the roots, naming them", async () => {
      const cwd = repository(root, "elsewhere");
      const result = await ctrl(["projects", "add", cwd, "--prefix", "EW"]);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain(
        `${cwd} is not directly inside a project root (${join(root, "lab")}, ${join(root, "work")}).`,
      );
    });

    it("refuses a folder that already has a store", async () => {
      const cwd = repository(join(root, "lab"), "todo-app");
      project(join(root, "lab"), "todo-app");
      const result = await ctrl(["projects", "add", cwd, "--prefix", "TD"]);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("todo-app already has a Beads store");
    });

    it("refuses a folder that is not the root of a git repository", async () => {
      mkdirSync(join(root, "lab", "plain"));
      const result = await ctrl(["projects", "add", join(root, "lab", "plain"), "--prefix", "PL"]);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain(
        "is not the root of a git repository. Run git init there first.",
      );
    });

    it("refuses a folder whose name is not a project slug", async () => {
      const cwd = repository(join(root, "lab"), "Reading List");
      const result = await ctrl(["projects", "add", cwd, "--prefix", "RL"]);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("Reading List is not a lowercase project slug");
    });
  });
});
