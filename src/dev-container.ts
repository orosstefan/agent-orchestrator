// A project's dev container, as a run's machine uses it: the open dev container format
// (https://containers.dev/implementors/json_reference/) in .devcontainer/devcontainer.json at the
// run's base commit. The workerd tab checks out that commit from the pack dispatch left in the
// run's folder, builds the sandbox image from build.dockerfile on top of the orchestrator's image,
// and sets containerEnv in the sandbox. Every other field is ignored. Each run also gets DEV_NAME
// and DEV_PORT_BASE, with or without a dev container, kept in its folder until ctrl close.
import { createHash } from "node:crypto";
import { closeSync, existsSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { isAbsolute, join, normalize, relative, resolve, sep } from "node:path";
import { parsePreview, type Preview } from "@orchestrator/run-protocol";
import { activeRunIds, runFolder, type RunFolder } from "./run-host.ts";
import { run, runAsync } from "./process.ts";

export const baseImage = "or-runner-sandbox:local";
export const devContainerFile = ".devcontainer/devcontainer.json";

// The fields of devcontainer.json the orchestrator uses.
export type DevContainer = {
  build?: { dockerfile?: string; context?: string };
  containerEnv?: Record<string, string>;
  // A shell command, or a command and its arguments run without a shell.
  initializeCommand?: string | string[];
  // customizations.orchestrator.preview: the recipe's device preview.
  preview?: Preview;
};

// customizations.orchestrator.preview of a parsed devcontainer.json, checked; undefined when the
// file does not set it. A refusal names the field.
export const previewSetting = (parsed: unknown, where: string): Preview | undefined => {
  const customizations = (parsed as { customizations?: unknown } | null)?.customizations;
  const orchestrator = (customizations as { orchestrator?: unknown } | null | undefined)
    ?.orchestrator;
  const preview = (orchestrator as { preview?: unknown } | null | undefined)?.preview;
  if (preview === undefined) return undefined;
  try {
    return parsePreview(preview, "customizations.orchestrator.preview");
  } catch (error) {
    throw new Error(`${where}: ${(error as Error).message}`);
  }
};

// JSON with comments and trailing commas, as the format allows, read as JSON: comments and
// trailing commas outside strings are dropped.
export const parseJsonc = (text: string): unknown => {
  let out = "";
  for (let i = 0; i < text.length; i += 1) {
    const c = text[i];
    if (c === '"') {
      let j = i + 1;
      while (j < text.length && text[j] !== '"') j += text[j] === "\\" ? 2 : 1;
      out += text.slice(i, j + 1);
      i = j;
    } else if (c === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i += 1;
      out += "\n";
    } else if (c === "/" && text[i + 1] === "*") {
      const end = text.indexOf("*/", i + 2);
      if (end < 0) throw new Error("a comment is not closed");
      i = end + 1;
    } else {
      out += c;
    }
  }
  return JSON.parse(out.replace(/,(\s*[}\]])/g, "$1"));
};

// The values that replace ${localEnv:NAME} and ${localEnv:NAME:default}: the run's DEV_NAME and
// DEV_PORT_BASE, then the machine's environment. A name without a value and without a default
// becomes empty, as the format says.
export const substituteLocalEnv = (value: string, local: Record<string, string | undefined>) =>
  value.replace(/\$\{localEnv:([A-Za-z_][A-Za-z0-9_]*)(?::([^}]*))?\}/g, (_, name, fallback) => {
    const found = local[name];
    return found !== undefined && found !== "" ? found : (fallback ?? "");
  });

// The run's base commit checked out in its folder, from the base pack dispatch left there, as a
// shallow repository whose history is that one commit; undefined for a run without one. A
// checkout of another commit, or a broken one, is made again.
export const checkoutBase = (folder: RunFolder, env: NodeJS.ProcessEnv) => {
  if (!existsSync(folder.pack) || !existsSync(folder.base)) return undefined;
  const commit = readFileSync(folder.base, "utf8").trim();
  const head = existsSync(folder.project)
    ? run("git", ["-C", folder.project, "rev-parse", "HEAD"], {
        env,
        allowFailure: true,
      }).stdout.trim()
    : "";
  if (head !== commit) {
    rmSync(folder.project, { recursive: true, force: true });
    run("git", ["init", "-q", folder.project], { env, what: "Creating the base checkout" });
    run("git", ["-C", folder.project, "index-pack", "--stdin"], {
      env,
      input: readFileSync(folder.pack),
      what: "Reading the base pack",
    });
    writeFileSync(join(folder.project, ".git/shallow"), `${commit}\n`);
    run("git", ["-C", folder.project, "checkout", "-q", "--detach", commit], {
      env,
      what: "Checking out the base commit",
    });
  }
  return { dir: folder.project, commit };
};

// The project's devcontainer.json at the checkout, or undefined when it has none. A file that does
// not parse stops the run, naming it.
export const readDevContainer = (checkout: string, commit: string): DevContainer | undefined => {
  const file = join(checkout, devContainerFile);
  if (!existsSync(file)) return undefined;
  const where = `${devContainerFile} at ${commit.slice(0, 7)}`;
  let parsed: unknown;
  try {
    parsed = parseJsonc(readFileSync(file, "utf8"));
  } catch (error) {
    throw new Error(`${where} is not valid JSON with comments: ${(error as Error).message}`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`${where} is not a JSON object.`);
  }
  const { build, containerEnv, initializeCommand } = parsed as Record<string, unknown>;
  const config: DevContainer = {};
  if (build !== undefined) {
    const { dockerfile, context } = (build ?? {}) as Record<string, unknown>;
    if (typeof build !== "object" || (dockerfile !== undefined && typeof dockerfile !== "string")) {
      throw new Error(`${where}: build.dockerfile must be a path.`);
    }
    if (context !== undefined && typeof context !== "string") {
      throw new Error(`${where}: build.context must be a path.`);
    }
    config.build = { dockerfile, context };
  }
  if (initializeCommand !== undefined) {
    if (typeof initializeCommand === "string") config.initializeCommand = initializeCommand;
    else if (
      Array.isArray(initializeCommand) &&
      initializeCommand.length > 0 &&
      initializeCommand.every((part) => typeof part === "string")
    ) {
      config.initializeCommand = initializeCommand as string[];
    } else if (initializeCommand && typeof initializeCommand === "object") {
      throw new Error(
        `${where}: initializeCommand as an object (commands run in parallel) is not supported. Use one command.`,
      );
    } else {
      throw new Error(`${where}: initializeCommand must be a command or an array of its words.`);
    }
  }
  if (containerEnv !== undefined) {
    if (
      !containerEnv ||
      typeof containerEnv !== "object" ||
      Object.values(containerEnv).some((value) => typeof value !== "string")
    ) {
      throw new Error(`${where}: containerEnv must map names to strings.`);
    }
    config.containerEnv = containerEnv as Record<string, string>;
  }
  const preview = previewSetting(parsed, where);
  if (preview) config.preview = preview;
  return config;
};

// A path the file names, relative to the devcontainer.json folder, that must stay inside the
// checkout.
const inside = (checkout: string, path: string, what: string) => {
  const full = resolve(checkout, ".devcontainer", path);
  const rel = relative(checkout, full);
  if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new Error(`${devContainerFile}: ${what} ${path} is outside the repository.`);
  }
  return { full, rel: normalize(rel) === "." ? "" : rel };
};

// Builds the run's sandbox image from build.dockerfile on top of the orchestrator's image, with
// BASE_IMAGE set to it, and returns its tag. The tag names its inputs, the base image and the
// Dockerfile's and context's contents at the commit, so a run from the same inputs reuses it.
export const buildDevImage = (
  project: string,
  checkout: { dir: string; commit: string },
  config: DevContainer,
  env: NodeJS.ProcessEnv,
  write: (text: string) => void,
  base = baseImage,
) => {
  const dockerfile = inside(checkout.dir, config.build!.dockerfile!, "build.dockerfile");
  const context = inside(checkout.dir, config.build!.context ?? ".", "build.context");
  if (!existsSync(dockerfile.full)) {
    throw new Error(
      `${devContainerFile} at ${checkout.commit.slice(0, 7)} names the Dockerfile ${dockerfile.rel}, which does not exist.`,
    );
  }
  const object = (path: string) =>
    run("git", ["-C", checkout.dir, "rev-parse", `${checkout.commit}:${path}`], {
      env,
      what: `Reading ${path || "the repository"} at the base commit`,
    }).stdout.trim();
  const baseId = run("docker", ["image", "inspect", "--format", "{{.Id}}", base], {
    env,
    what: `Inspecting ${base}`,
  }).stdout.trim();
  const inputs = [baseId, object(dockerfile.rel), dockerfile.rel, object(context.rel), context.rel];
  const hash = createHash("sha256").update(inputs.join("\n")).digest("hex").slice(0, 16);
  const tag = `or-dev-${project}:${hash}`;
  const built =
    run("docker", ["image", "inspect", "--format", "{{.Id}}", tag], { env, allowFailure: true })
      .status === 0;
  if (built) {
    write(`[serve] the project's dev container image ${tag} is built already\n`);
    return tag;
  }
  write(`[serve] building the project's dev container image ${tag} from ${dockerfile.rel}\n`);
  const result = run(
    "docker",
    [
      "build",
      "--progress=plain",
      "-f",
      dockerfile.full,
      "--build-arg",
      `BASE_IMAGE=${base}`,
      "--label",
      `or.dev.commit=${checkout.commit}`,
      "-t",
      tag,
      context.full,
    ],
    { env, allowFailure: true },
  );
  if (result.status !== 0) {
    const lines = `${result.stdout}\n${result.stderr}`.trim().split("\n").slice(-20).join("\n");
    throw new Error(
      `Building the project's dev container image from ${dockerfile.rel} failed:\n${lines}`,
    );
  }
  return tag;
};

// The run's DEV_NAME and DEV_PORT_BASE.
export type DevValues = { DEV_NAME: string; DEV_PORT_BASE: string };

export const portBlock = 20;
const firstPort = 56000;
const lastPort = 65535;

const portFree = (port: number) =>
  new Promise<boolean>((done) => {
    const server = createServer();
    server.once("error", () => done(false));
    server.listen({ port, host: "0.0.0.0", exclusive: true }, () => server.close(() => done(true)));
  });

// The run's values, recorded in its folder so a restart keeps them. A new run's name is its issue
// ID with a short suffix of its own; its port block is the first of 20 ports from 56000 upward
// that no other run in the runner folder holds and that is free on the machine. A lock file in the
// runner folder keeps two starting runs from taking the same block.
export const devValues = async (
  runnerDir: string,
  runId: string,
  project: string | undefined,
  random: () => string = () => Math.random().toString(16).slice(2, 6).padEnd(4, "0"),
): Promise<DevValues> => {
  const folder = runFolder(runnerDir, runId);
  const read = (file: string) => {
    try {
      const values = JSON.parse(readFileSync(file, "utf8")) as Partial<DevValues>;
      return values.DEV_NAME && values.DEV_PORT_BASE ? (values as DevValues) : undefined;
    } catch {
      return undefined;
    }
  };
  const kept = read(folder.dev);
  if (kept) return kept;
  // The issue ID from the run ID: <project>-<issue>-<8 characters of the issue's fingerprint>.
  const issue =
    project && runId.startsWith(`${project}-`)
      ? runId.slice(project.length + 1).replace(/-[a-z0-9]{8}$/, "")
      : runId.replace(/-[a-z0-9]{8}$/, "");
  const name = `${issue}-${random()}`;
  const lock = join(runnerDir, "dev-ports.lock");
  let fd: number | undefined;
  for (let attempt = 0; fd === undefined; attempt += 1) {
    try {
      fd = openSync(lock, "wx");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      if (attempt > 100) {
        throw new Error(
          `${lock} has been held for 10 seconds. If no run is starting, remove it and start the tab again.`,
        );
      }
      await new Promise((done) => setTimeout(done, 100));
    }
  }
  try {
    const taken = new Set(
      activeRunIds(runnerDir)
        .filter((id) => id !== runId)
        .map((id) => read(runFolder(runnerDir, id).dev)?.DEV_PORT_BASE),
    );
    for (let base = firstPort; base + portBlock - 1 <= lastPort; base += portBlock) {
      if (taken.has(String(base))) continue;
      let free = true;
      for (let port = base; free && port < base + portBlock; port += 1) free = await portFree(port);
      if (!free) continue;
      const values = { DEV_NAME: name, DEV_PORT_BASE: String(base) };
      writeFileSync(folder.dev, `${JSON.stringify(values)}\n`);
      return values;
    }
    throw new Error(`No block of ${portBlock} free ports from ${firstPort} on this machine.`);
  } finally {
    closeSync(fd);
    rmSync(lock, { force: true });
  }
};

// Runs the project's initializeCommand on the run's machine, in the checkout of the base commit,
// with the machine's environment plus DEV_NAME and DEV_PORT_BASE, its output in the workerd tab.
// A string runs through the shell; an array runs as a command and its arguments. It runs every
// time the tab starts, so a project's command must tolerate services already running. A non-zero
// exit stops the run before its sandbox starts.
export const runInitializeCommand = async (
  command: string | string[],
  checkout: string,
  dev: DevValues,
  env: NodeJS.ProcessEnv,
  write: (text: string) => void,
) => {
  const [file, ...args] = typeof command === "string" ? ["/bin/sh", "-c", command] : command;
  write(
    `[serve] initializeCommand: ${typeof command === "string" ? command : command.join(" ")}\n`,
  );
  let tail = "";
  const result = await runAsync(file, args, {
    cwd: checkout,
    env: { ...env, ...dev },
    stdio: ["ignore", "pipe", "pipe"],
    allowFailure: true,
    onOutput: (chunk) => {
      const text = chunk.toString();
      write(text);
      tail = (tail + text).slice(-4000);
    },
  }).catch((error: Error) => ({ status: 127, signal: null, error }));
  if (result.status !== 0) {
    const last = tail.trim().split("\n").slice(-15).join("\n");
    const how =
      "error" in result && result.error
        ? result.error.message
        : `exited ${result.status ?? result.signal}`;
    throw new Error(
      `The project's initializeCommand ${how}, so the run's sandbox did not start.${last ? `\n${last}` : ""}`,
    );
  }
};

// Removes the services a run's initializeCommand started on this machine: every Docker
// container, volume, and network whose name contains the run's DEV_NAME. Only for a project with
// an initializeCommand. Returns what could not be removed; nothing stops the close.
export const removeServices = (folder: RunFolder, env: NodeJS.ProcessEnv): string[] => {
  let name: string | undefined;
  try {
    name = (JSON.parse(readFileSync(folder.dev, "utf8")) as Partial<DevValues>).DEV_NAME;
  } catch {
    return [];
  }
  let config: DevContainer | undefined;
  try {
    const commit = readFileSync(folder.base, "utf8").trim();
    config = readDevContainer(folder.project, commit);
  } catch {
    config = undefined;
  }
  if (!name || !config?.initializeCommand) return [];
  const failures: string[] = [];
  const docker = (args: string[]) => run("docker", args, { env, allowFailure: true });
  for (const [kind, list, remove] of [
    ["container", ["ps", "-aq", "--filter", `name=${name}`], ["rm", "-f"]],
    ["volume", ["volume", "ls", "-q", "--filter", `name=${name}`], ["volume", "rm", "-f"]],
    ["network", ["network", "ls", "-q", "--filter", `name=${name}`], ["network", "rm"]],
  ] as const) {
    const listed = docker([...list]);
    if (listed.status !== 0) {
      failures.push(
        `Listing the ${kind}s of ${name} failed: ${listed.stderr.trim() || `exit ${listed.status}`}`,
      );
      continue;
    }
    const ids = listed.stdout
      .split("\n")
      .map((id) => id.trim())
      .filter(Boolean);
    if (ids.length === 0) continue;
    const removed = docker([...remove, ...ids]);
    if (removed.status !== 0) {
      failures.push(
        `Removing the ${kind}s of ${name} failed: ${removed.stderr.trim() || `exit ${removed.status}`}`,
      );
    }
  }
  return failures;
};
