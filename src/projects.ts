// Projects are found, not listed: a project is a folder directly inside one of the project roots
// that holds a Beads store, named by its folder. Only ctrl on the Mac, run from the orchestrator
// checkout, looks projects up; no run tab does.
import { readdirSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { run } from "./process.ts";

export const projectSlug = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export type Project = { name: string; cwd: string; env: NodeJS.ProcessEnv };

// The orchestrator checkout this ctrl runs from, whatever its folder is called.
const orchestratorFolder = fileURLToPath(new URL("..", import.meta.url)).replace(/\/$/, "");

const expandHome = (path: string, env: NodeJS.ProcessEnv) => {
  const home = env.HOME?.trim() || homedir();
  if (path === "~") return home;
  return path.startsWith("~/") ? join(home, path.slice(2)) : path;
};

// The folders searched for projects: OR_PROJECT_ROOTS, separated by ':' like PATH, or else the
// folder that holds the orchestrator checkout.
export const projectRoots = (env: NodeJS.ProcessEnv) => {
  const roots = (env.OR_PROJECT_ROOTS ?? "")
    .split(":")
    .map((root) => root.trim())
    .filter(Boolean)
    .map((root) => resolve(expandHome(root, env)));
  return roots.length ? [...new Set(roots)] : [dirname(orchestratorFolder)];
};

const hasStore = (cwd: string) =>
  statSync(join(cwd, ".beads", "metadata.json"), { throwIfNoEntry: false })?.isFile() === true;

// Every project in the roots by name. The same name in two roots is refused, since a command
// could not tell which store it means.
const discover = (env: NodeJS.ProcessEnv) => {
  const roots = projectRoots(env);
  const found = new Map<string, string>();
  for (const root of roots) {
    let names: string[];
    try {
      names = readdirSync(root);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
    for (const name of names.filter((entry) => projectSlug.test(entry)).sort()) {
      const cwd = join(root, name);
      if (!hasStore(cwd)) continue;
      const other = found.get(name);
      if (other !== undefined) {
        throw new Error(
          `Project ${name} is in two project roots: ${other} and ${cwd}. Rename or move one of them.`,
        );
      }
      found.set(name, cwd);
    }
  }
  return { roots, found };
};

// The projects with their workspaces, and the roots searched, so agents can pick a project.
export const listProjects = (env: NodeJS.ProcessEnv) => {
  const { roots, found } = discover(env);
  return {
    roots,
    projects: [...found]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([project, workspace]) => ({ project, workspace, store: true })),
  };
};

// Selects the project's own .beads store so bd never falls back to another workspace.
export const resolveProject = (name: string, env: NodeJS.ProcessEnv): Project => {
  if (!projectSlug.test(name)) throw new Error("project must be a lowercase project slug.");
  const { roots, found } = discover(env);
  const cwd = found.get(name);
  if (cwd === undefined) {
    const known = [...found.keys()].sort().join(", ") || "none";
    throw new Error(
      `Unknown project ${name}. Known projects: ${known}, in ${roots.join(", ")}. A project is a folder directly inside one of these with a Beads store; create one with ctrl projects add.`,
    );
  }
  const projectEnv: NodeJS.ProcessEnv = { ...env, BEADS_DIR: join(cwd, ".beads") };
  delete projectEnv.BD_DB;
  delete projectEnv.BEADS_DB;
  return { name, cwd, env: projectEnv };
};

const realpath = (path: string) => {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
};

// Creates the Beads store of a new project: a git repository directly inside one of the roots,
// with a slug name and no store yet. bd init commits its files there, which the person reviews;
// nothing is pushed. Returns the project as ctrl projects lists it, and that commit.
// `from` is the folder a relative path is relative to: the command's.
export const addProject = (
  folder: string,
  prefix: string,
  env: NodeJS.ProcessEnv,
  from = process.cwd(),
) => {
  const cwd = realpath(resolve(from, expandHome(folder, env)));
  const roots = projectRoots(env);
  const where = roots.join(", ");
  if (!roots.map(realpath).includes(dirname(cwd))) {
    throw new Error(
      `${cwd} is not directly inside a project root (${where}). Move it into one, or add its folder to OR_PROJECT_ROOTS.`,
    );
  }
  const name = basename(cwd);
  if (!projectSlug.test(name)) {
    throw new Error(
      `${name} is not a lowercase project slug, such as todo-app. Rename the folder.`,
    );
  }
  if (!/^[A-Za-z][A-Za-z0-9]*$/.test(prefix)) {
    throw new Error("--prefix must be letters and digits, starting with a letter, such as TD.");
  }
  const top = run("git", ["rev-parse", "--show-toplevel"], { cwd, env, allowFailure: true });
  if (top.status !== 0 || realpath(top.stdout.trim()) !== cwd) {
    throw new Error(`${cwd} is not the root of a git repository. Run git init there first.`);
  }
  if (hasStore(cwd)) {
    throw new Error(`${name} already has a Beads store; ctrl projects lists it.`);
  }
  const bdEnv: NodeJS.ProcessEnv = { ...env };
  delete bdEnv.BEADS_DIR;
  delete bdEnv.BD_DB;
  delete bdEnv.BEADS_DB;
  run("bd", ["init", `--prefix=${prefix}`, "--skip-agents", "--skip-hooks", "--quiet"], {
    cwd,
    env: bdEnv,
    what: `Creating the Beads store of ${name}`,
  });
  const project = resolveProject(name, env);
  // The store stays on this machine: no Dolt remote.
  const remotes = JSON.parse(bd(project, ["dolt", "remote", "list", "--json"]) || "[]") as {
    name?: string;
  }[];
  if (remotes.length) {
    const names = remotes.map((remote) => remote.name ?? "?").join(", ");
    throw new Error(
      `bd init set the Dolt remote ${names} in ${name}. Remove it with: cd ${cwd} && bd dolt remote remove ${remotes[0].name ?? "<name>"}`,
    );
  }
  const commit = run("git", ["log", "-1", "--format=%H %s"], { cwd, env }).stdout.trim();
  return { project: name, workspace: cwd, store: true, commit };
};

// The statuses ctrl gives issues in a project's Beads store, besides Beads' own. wip keeps them in
// bd list and out of bd ready.
export const runStatuses = ["building"] as const;

// Adds ctrl's statuses to the store's custom statuses, keeping any the project has of its own.
export const ensureRunStatuses = (project: Project) => {
  const { value } = JSON.parse(bd(project, ["config", "get", "status.custom", "--json"])) as {
    value?: string;
  };
  const entries = (value ?? "")
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
  const names = new Set(entries.map((entry) => entry.split(":")[0]));
  const missing = runStatuses.filter((status) => !names.has(status));
  if (missing.length === 0) return;
  const statuses = [...entries, ...missing.map((status) => `${status}:wip`)].join(",");
  bd(project, ["config", "set", "status.custom", statuses]);
};

// Runs bd in the project's Beads store; fails with its error output.
export const bd = (project: Project, args: string[]) =>
  run("bd", args, { cwd: project.cwd, env: project.env }).stdout;
