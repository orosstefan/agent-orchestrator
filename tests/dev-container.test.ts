import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  buildDevImage,
  checkoutBase,
  devValues,
  parseJsonc,
  previewSetting,
  readDevContainer,
  removeServices,
  runInitializeCommand,
  substituteLocalEnv,
} from "../src/dev-container.ts";
import { runFolder } from "../src/run-host.ts";
import { calls, fakeTool } from "./fakes.ts";

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@example.com",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@example.com",
    },
  }).trim();

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "devc-"));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

// A project repository with `files` at one commit, its base pack in the run's folder as dispatch
// leaves it.
const savedProject = (files: Record<string, string>, runId = "todo-app-td-01-1a2b3c4d") => {
  const repo = join(root, "repo");
  mkdirSync(repo);
  git(repo, "init", "-q", "-b", "staging");
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(join(repo, path, ".."), { recursive: true });
    writeFileSync(join(repo, path), content);
  }
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "--allow-empty", "-m", "base");
  const commit = git(repo, "rev-parse", "HEAD");
  const folder = runFolder(join(root, "runs"), runId);
  mkdirSync(folder.dir, { recursive: true });
  writeFileSync(
    folder.pack,
    execFileSync(
      "sh",
      ["-c", "git rev-list --objects --no-walk HEAD | git pack-objects -q --stdout"],
      { cwd: repo },
    ),
  );
  writeFileSync(folder.base, `${commit}\n`);
  return { folder, commit };
};

describe("devcontainer.json", () => {
  it("reads JSON with comments and trailing commas, keeping both inside strings", () => {
    expect(
      parseJsonc(`{
        // the image
        "build": { "dockerfile": "Dockerfile", }, /* block */
        "containerEnv": { "URL": "http://a//b", "X": "/* not a comment */", },
      }`),
    ).toEqual({
      build: { dockerfile: "Dockerfile" },
      containerEnv: { URL: "http://a//b", X: "/* not a comment */" },
    });
  });

  it("replaces ${localEnv:NAME} and ${localEnv:NAME:default}", () => {
    const local = { DEV_PORT_BASE: "56020", HOME: "/home/x" };
    expect(substituteLocalEnv("http://host.docker.internal:${localEnv:DEV_PORT_BASE}", local)).toBe(
      "http://host.docker.internal:56020",
    );
    expect(substituteLocalEnv("${localEnv:MISSING:fallback}-${localEnv:MISSING}", local)).toBe(
      "fallback-",
    );
    expect(substituteLocalEnv("${containerWorkspaceFolder}", local)).toBe(
      "${containerWorkspaceFolder}",
    );
  });

  it("checks out the base commit from the pack and reads its dev container", () => {
    const { folder, commit } = savedProject({
      ".devcontainer/devcontainer.json": '{ "build": { "dockerfile": "Dockerfile" }, "name": "x" }',
      ".devcontainer/Dockerfile": "ARG BASE_IMAGE\nFROM ${BASE_IMAGE}\n",
    });
    const checkout = checkoutBase(folder, process.env)!;
    expect(checkout).toEqual({ dir: folder.project, commit });
    expect(readFileSync(join(folder.project, ".devcontainer/Dockerfile"), "utf8")).toContain(
      "FROM",
    );
    // Other fields are ignored.
    expect(readDevContainer(checkout.dir, commit)).toEqual({ build: { dockerfile: "Dockerfile" } });
    // Checking out again keeps the checkout.
    writeFileSync(join(folder.project, "marker"), "");
    checkoutBase(folder, process.env);
    expect(existsSync(join(folder.project, "marker"))).toBe(true);
  });

  it("has none for a project without the file, or a run without a base pack", () => {
    const { folder, commit } = savedProject({ "README.md": "x" });
    expect(readDevContainer(checkoutBase(folder, process.env)!.dir, commit)).toBeUndefined();
    expect(checkoutBase(runFolder(join(root, "runs"), "other-run"), process.env)).toBeUndefined();
  });

  it("refuses a file that does not parse, naming it", () => {
    const { folder, commit } = savedProject({ ".devcontainer/devcontainer.json": "{ nope" });
    const checkout = checkoutBase(folder, process.env)!;
    expect(() => readDevContainer(checkout.dir, commit)).toThrow(
      `.devcontainer/devcontainer.json at ${commit.slice(0, 7)} is not valid JSON with comments`,
    );
  });
});

describe("the dev container image", () => {
  let bin: string;
  let env: NodeJS.ProcessEnv;
  beforeEach(() => {
    bin = join(root, "bin");
    mkdirSync(bin);
    env = { ...process.env, PATH: `${bin}:${process.env.PATH}` };
  });

  const project = () => {
    const { folder } = savedProject({
      ".devcontainer/devcontainer.json":
        '{ "build": { "dockerfile": "Dockerfile", "context": ".." } }',
      ".devcontainer/Dockerfile": "ARG BASE_IMAGE\nFROM ${BASE_IMAGE}\nRUN true\n",
      "package.json": "{}",
    });
    const checkout = checkoutBase(folder, env)!;
    return { checkout, config: readDevContainer(checkout.dir, checkout.commit)! };
  };

  it("builds on the orchestrator's image, and reuses an image from the same inputs", () => {
    // docker: the base image has an ID; the project image does not exist until it is built.
    fakeTool(
      bin,
      "docker",
      `if [ "$1 $2" = "image inspect" ]; then
  case "\${@: -1}" in or-runner-sandbox:local) echo sha256:base;; *) [ -f "${bin}/built" ] && echo sha256:dev || exit 1;; esac
elif [ "$1" = build ]; then touch "${bin}/built"; fi`,
    );
    const { checkout, config } = project();
    const tag = buildDevImage("todo-app", checkout, config, env, () => {});
    expect(tag).toMatch(/^or-dev-todo-app:[0-9a-f]{16}$/);
    const build = calls(bin).find((call) => call.startsWith("docker build"));
    expect(build).toBe(
      `docker build --progress=plain -f ${checkout.dir}/.devcontainer/Dockerfile --build-arg BASE_IMAGE=or-runner-sandbox:local --label or.dev.commit=${checkout.commit} -t ${tag} ${checkout.dir}`,
    );
    let said = "";
    expect(buildDevImage("todo-app", checkout, config, env, (text) => (said += text))).toBe(tag);
    expect(said).toContain("is built already");
    expect(calls(bin).filter((call) => call.startsWith("docker build"))).toHaveLength(1);
  });

  it("stops with the build's last lines when it fails", () => {
    fakeTool(
      bin,
      "docker",
      `if [ "$1 $2" = "image inspect" ]; then [ "\${@: -1}" = or-runner-sandbox:local ] && echo sha256:base || exit 1
else echo "step 1"; echo "E: Unable to locate package nope" >&2; exit 1; fi`,
    );
    const { checkout, config } = project();
    expect(() => buildDevImage("todo-app", checkout, config, env, () => {})).toThrow(
      /failed:\n(.|\n)*E: Unable to locate package nope/,
    );
  });

  it("refuses a Dockerfile that does not exist, or a context outside the repository", () => {
    const { checkout } = project();
    expect(() =>
      buildDevImage("todo-app", checkout, { build: { dockerfile: "Missing" } }, env, () => {}),
    ).toThrow("names the Dockerfile .devcontainer/Missing, which does not exist");
    expect(() =>
      buildDevImage(
        "todo-app",
        checkout,
        { build: { dockerfile: "Dockerfile", context: "../.." } },
        env,
        () => {},
      ),
    ).toThrow("build.context ../.. is outside the repository");
  });
});

describe("a run's DEV_NAME and DEV_PORT_BASE", () => {
  const runs = () => join(root, "runs");
  const open = (runId: string) => mkdirSync(runFolder(runs(), runId).dir, { recursive: true });

  it("names the run after its issue and gives open runs different port blocks", async () => {
    open("todo-app-td-01-1a2b3c4d");
    open("todo-app-td-02-5e6f7a8b");
    const first = await devValues(runs(), "todo-app-td-01-1a2b3c4d", "todo-app", () => "a1b2");
    const second = await devValues(runs(), "todo-app-td-02-5e6f7a8b", "todo-app", () => "c3d4");
    expect(first.DEV_NAME).toBe("td-01-a1b2");
    expect(second.DEV_NAME).toBe("td-02-c3d4");
    expect(Number(second.DEV_PORT_BASE) - Number(first.DEV_PORT_BASE)).toBeGreaterThanOrEqual(20);
    // A restart keeps them.
    expect(await devValues(runs(), "todo-app-td-01-1a2b3c4d", "todo-app", () => "ffff")).toEqual(
      first,
    );
    // A closed run's block is free again.
    rmSync(runFolder(runs(), "todo-app-td-01-1a2b3c4d").dir, { recursive: true });
    open("todo-app-td-03-9a8b7c6d");
    expect((await devValues(runs(), "todo-app-td-03-9a8b7c6d", "todo-app")).DEV_PORT_BASE).toBe(
      first.DEV_PORT_BASE,
    );
  });

  it("skips a block with a port in use on the machine", async () => {
    open("todo-app-td-01-1a2b3c4d");
    const probe = await devValues(runs(), "todo-app-td-01-1a2b3c4d", "todo-app");
    rmSync(runFolder(runs(), "todo-app-td-01-1a2b3c4d").dev);
    const server = createServer();
    await new Promise<void>((done) =>
      server.listen({ port: Number(probe.DEV_PORT_BASE) + 5, host: "0.0.0.0" }, done),
    );
    try {
      const values = await devValues(runs(), "todo-app-td-01-1a2b3c4d", "todo-app");
      expect(Number(values.DEV_PORT_BASE)).toBeGreaterThan(Number(probe.DEV_PORT_BASE));
    } finally {
      server.close();
    }
  });
});

describe("initializeCommand", () => {
  const dev = { DEV_NAME: "td-01-a1b2", DEV_PORT_BASE: "56020" };

  it("reads a command, or a command and its arguments, and refuses the parallel form", () => {
    const read = (value: string) => {
      const { folder, commit } = savedProject({
        ".devcontainer/devcontainer.json": `{ "initializeCommand": ${value} }`,
      });
      return () => readDevContainer(checkoutBase(folder, process.env)!.dir, commit);
    };
    expect(read('"pnpm services"')()).toEqual({ initializeCommand: "pnpm services" });
    rmSync(join(root, "repo"), { recursive: true });
    rmSync(join(root, "runs"), { recursive: true });
    expect(read('["pnpm", "services"]')()).toEqual({ initializeCommand: ["pnpm", "services"] });
    rmSync(join(root, "repo"), { recursive: true });
    rmSync(join(root, "runs"), { recursive: true });
    expect(read('{ "db": "pnpm db" }')).toThrow(
      "initializeCommand as an object (commands run in parallel) is not supported",
    );
  });

  it("runs in the checkout with DEV_NAME and DEV_PORT_BASE, through the shell for a string", async () => {
    let output = "";
    await runInitializeCommand(
      'echo "$DEV_NAME $DEV_PORT_BASE $(basename "$PWD")"',
      root,
      dev,
      process.env,
      (text) => (output += text),
    );
    expect(output).toContain(`td-01-a1b2 56020 ${root.split("/").at(-1)}\n`);
    output = "";
    await runInitializeCommand(["echo", "$DEV_NAME"], root, dev, process.env, (t) => (output += t));
    // Without a shell, nothing is expanded.
    expect(output).toContain("$DEV_NAME\n");
  });

  it("stops the run with the command's last output when it fails", async () => {
    await expect(
      runInitializeCommand(
        "echo starting; echo 'port is taken' >&2; exit 3",
        root,
        dev,
        process.env,
        () => {},
      ),
    ).rejects.toThrow(
      /initializeCommand exited 3, so the run's sandbox did not start\.\n(.|\n)*port is taken/,
    );
    await expect(
      runInitializeCommand(["/no/such/tool"], root, dev, process.env, () => {}),
    ).rejects.toThrow(/initializeCommand .*so the run's sandbox did not start/);
  });

  it("removes the containers, volumes, and networks named with the run's DEV_NAME at close", () => {
    const bin = join(root, "bin");
    mkdirSync(bin);
    // Each kind has one, except networks, whose removal fails.
    fakeTool(
      bin,
      "docker",
      `case "$1 $2" in
  "ps -aq") echo c1;; "volume ls") echo v1;; "network ls") echo n1;;
  "network rm") echo "network n1 has active endpoints" >&2; exit 1;;
esac`,
    );
    const env = { ...process.env, PATH: `${bin}:${process.env.PATH}` };
    const { folder } = savedProject({
      ".devcontainer/devcontainer.json": '{ "initializeCommand": "pnpm services" }',
    });
    checkoutBase(folder, env);
    writeFileSync(folder.dev, JSON.stringify(dev));
    expect(removeServices(folder, env)).toEqual([
      "Removing the networks of td-01-a1b2 failed: network n1 has active endpoints",
    ]);
    expect(calls(bin)).toEqual([
      "docker ps -aq --filter name=td-01-a1b2",
      "docker rm -f c1",
      "docker volume ls -q --filter name=td-01-a1b2",
      "docker volume rm -f v1",
      "docker network ls -q --filter name=td-01-a1b2",
      "docker network rm n1",
    ]);
  });

  it("removes nothing for a project without initializeCommand", () => {
    const bin = join(root, "bin");
    mkdirSync(bin);
    fakeTool(bin, "docker");
    const env = { ...process.env, PATH: `${bin}:${process.env.PATH}` };
    const { folder } = savedProject({ ".devcontainer/devcontainer.json": "{}" });
    checkoutBase(folder, env);
    writeFileSync(folder.dev, JSON.stringify(dev));
    expect(removeServices(folder, env)).toEqual([]);
    expect(calls(bin)).toEqual([]);
  });
});

describe("the recipe's device preview", () => {
  const preview = { device: "ios", port: 8081, link: "myapp://dev?url=${url}" };
  const at = (value: unknown) =>
    previewSetting({ customizations: { orchestrator: { preview: value } } }, "recipe");

  it("is customizations.orchestrator.preview, and absent without it", () => {
    expect(at(preview)).toEqual(preview);
    expect(previewSetting({}, "recipe")).toBeUndefined();
    expect(previewSetting({ customizations: { vscode: {} } }, "recipe")).toBeUndefined();
    expect(previewSetting({ customizations: { orchestrator: {} } }, "recipe")).toBeUndefined();
  });

  it("refuses any other value, naming the field", () => {
    expect(() => at({ ...preview, device: "android" })).toThrow(
      "recipe: customizations.orchestrator.preview.device",
    );
    expect(() => at({ ...preview, port: 70000 })).toThrow(
      "customizations.orchestrator.preview.port",
    );
    expect(() => at({ ...preview, link: "myapp://dev" })).toThrow(
      "customizations.orchestrator.preview.link",
    );
    expect(() => at(null)).toThrow("customizations.orchestrator.preview");
  });
});
