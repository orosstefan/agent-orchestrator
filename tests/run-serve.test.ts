import { spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runFolder, stopRun, workerdConfig } from "../src/run-host.ts";
import { applyWhenStarted, serveRun } from "../src/run-serve.ts";

const template = readFileSync(
  join(import.meta.dirname, "../apps/runner/workerd/config.capnp"),
  "utf8",
);

const tool = (bin: string, name: string, body: string, dir = bin) =>
  writeFileSync(
    join(dir, name),
    `#!/bin/bash\necho "${name} $*" >> "${bin}/calls.log"\n${body}\n`,
    {
      mode: 0o755,
    },
  );

describe("a run's workerd config", () => {
  it("puts the sockets in the run's folder and embeds the Worker copied next to it", () => {
    const folder = runFolder("/Users/sample/.orchestrator", "todo-app-run");
    const config = workerdConfig(template, folder, "unix:///Users/sample/.docker/run/docker.sock");
    expect(config).toContain('"unix:/Users/sample/.orchestrator/todo-app-run/api.sock"');
    expect(config).toContain('"unix:/Users/sample/.orchestrator/todo-app-run/viewer.sock"');
    expect(config).toContain('"unix:/Users/sample/.docker/run/docker.sock"');
    expect(config).toContain('embed "worker.js"');
    const settings = config
      .split("\n")
      .filter((line) => !line.startsWith("#"))
      .join("\n");
    expect(settings).not.toMatch(/@RUN_DIR@|@DOCKER_SOCKET@|\.\.\/dist/);
  });

  it("adds preview.sock, which names the run, only for a device-preview run", () => {
    const folder = runFolder("/Users/sample/.orchestrator", "todo-app-run");
    const plain = workerdConfig(template, folder, "unix:///d.sock");
    expect(plain).not.toContain("/todo-app-run/preview.sock");
    const config = workerdConfig(template, folder, "unix:///d.sock", undefined, true);
    expect(config).toContain('"unix:/Users/sample/.orchestrator/todo-app-run/preview.sock"');
    expect(config).toContain('value = "preview"');
    expect(config).toContain('(name = "x-or-run", value = "todo-app-run")');
    expect(config).not.toContain("@PREVIEW_SOCKET@");
  });

  it("refuses a template that no longer has what it replaces", () => {
    const folder = runFolder("/runs", "r1");
    expect(() => workerdConfig("nothing here", folder, "unix:///d.sock")).toThrow(
      "The runner's config no longer contains @RUN_DIR@.",
    );
  });
});

describe("serving and stopping a run", { timeout: 120_000 }, () => {
  let root: string;
  let bin: string;
  let env: NodeJS.ProcessEnv;
  const calls = () => readFileSync(join(bin, "calls.log"), "utf8").trim().split("\n");

  // The run's runtime: here a plain folder, so the Worker is built in it, as in a checkout.
  const runtime = () => join(root, "runtime");
  const commit = "e".repeat(40);

  beforeEach(() => {
    // A short folder: the run's sockets live in it.
    root = mkdtempSync("/tmp/or-serve-");
    bin = join(root, "bin");
    const runner = join(runtime(), "apps/runner");
    mkdirSync(bin);
    mkdirSync(join(runner, "workerd"), { recursive: true });
    mkdirSync(join(runner, "dist"));
    mkdirSync(join(runner, "node_modules/workerd/bin"), { recursive: true });
    writeFileSync(join(runner, "workerd/config.capnp"), template);
    writeFileSync(join(runner, "dist/worker.js"), "export default {};\n");
    mkdirSync(join(root, "runs/todo-app-run"), { recursive: true });
    writeFileSync(join(root, "runs/secrets.enc.env"), "encrypted\n");
    // The commit dispatch picked for the run.
    writeFileSync(join(root, "runs/todo-app-run/release"), `${commit}\n`);
    tool(bin, "pnpm", 'echo "1.2.3"');
    tool(bin, "docker", '[ "$1" = context ] && echo "unix:///var/run/docker.sock"; exit 0');
    // sops decrypts secrets.enc.env to JSON.
    writeFileSync(
      join(bin, "secrets.json"),
      JSON.stringify({
        CLAUDE_CODE_OAUTH_TOKEN: "c",
        CODEX_AUTH_JSON: '{"a":1}',
        GITHUB_TOKEN: "g",
      }),
    );
    // A project's file decrypts to its keys.
    writeFileSync(join(bin, "project.json"), JSON.stringify({ FOO: "dev-value-long", OR_X: "no" }));
    tool(
      bin,
      "sops",
      `case "\${@: -1}" in *project-secrets/*) cat "${bin}/project.json";; *) cat "${bin}/secrets.json";; esac`,
    );
    // workerd's own binary, where the runtime has it: records what it was given and runs until stopped.
    tool(
      bin,
      "workerd",
      // It writes workerd.env once its trap is set, so a test stops it only after that.
      `trap 'exit 0' TERM
printf '%s\\n' "$CLAUDE_CODE_OAUTH_TOKEN" "$CODEX_AUTH_JSON" "$GITHUB_TOKEN" "$PROJECT_ENV" "$DEV_ENV" > "${bin}/workerd.env"
echo "workerd says hello"; echo "workerd complains" >&2
while :; do sleep 0.05; done`,
      join(runner, "node_modules/workerd/bin"),
    );
    env = { PATH: `${bin}:${process.env.PATH}`, HOME: root, OR_RUNNER_DIR: join(root, "runs") };
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it("builds the runner, starts workerd with the secrets, and ctrl close stops it by its ID", async () => {
    let output = "";
    const serving = serveRun("todo-app-run", runtime(), env, (text) => (output += text));
    const folder = runFolder(join(root, "runs"), "todo-app-run");
    // workerd got the secrets in its environment.
    await expect
      .poll(
        () =>
          existsSync(join(bin, "workerd.env"))
            ? readFileSync(join(bin, "workerd.env"), "utf8")
            : "",
        {
          timeout: 30_000,
        },
      )
      .toBe('c\n{"a":1}\ng\n{}\n{}\n');
    // Everything is built from the run's runtime, and the image is labelled with its commit.
    expect(calls()).toEqual(
      expect.arrayContaining([
        "pnpm exec nx build runner --output-style=static",
        "pnpm view @anthropic-ai/claude-code version",
        `docker build --pull -q -t or-runner-sandbox:local --label or.runner.commit=${commit} --build-arg CLAUDE_CODE_VERSION=1.2.3 --build-arg CODEX_VERSION=1.2.3 --build-arg PLAYWRIGHT_CLI_VERSION=1.2.3 ` +
          join(runtime(), "apps/runner/sandbox"),
        `workerd serve --experimental ${folder.config} config --directory-path runner-do-storage=${folder.durableObjects} --directory-path runner-workflows-storage=${folder.workflows}`,
      ]),
    );
    expect(readFileSync(join(folder.dir, "worker.js"), "utf8")).toBe("export default {};\n");
    expect(readFileSync(folder.config, "utf8")).toContain(`"unix:${folder.api}"`);
    expect(existsSync(folder.durableObjects) && existsSync(folder.workflows)).toBe(true);
    const pid = Number(readFileSync(folder.pid, "utf8"));
    expect(pid).toBeGreaterThan(0);

    // What workerd printed is shown in the tab and kept in the run's folder.
    await vi.waitFor(() => {
      const log = readFileSync(folder.log, "utf8");
      expect(log).toContain("workerd says hello\n");
      expect(log).toContain("workerd complains\n");
    });
    expect(output).toContain("workerd says hello\n");

    await stopRun(folder);
    expect(await serving).toBe(0);
    expect(existsSync(folder.dir)).toBe(false);
    expect(output).toContain("[serve] workerd for todo-app-run stopped (exit 0)");
  });

  it("gives workerd the run's project's keys in memory, and nothing for its other values", async () => {
    mkdirSync(join(root, "runs/project-secrets"));
    writeFileSync(join(root, "runs/project-secrets/todo-app.enc.env"), "encrypted\n");
    let output = "";
    const serving = serveRun(
      "todo-app-run",
      runtime(),
      { ...env, OR_PROJECT: "todo-app" },
      (text) => (output += text),
    );
    const folder = runFolder(join(root, "runs"), "todo-app-run");
    await expect
      .poll(
        () =>
          existsSync(join(bin, "workerd.env"))
            ? readFileSync(join(bin, "workerd.env"), "utf8")
            : "",
        {
          timeout: 30_000,
        },
      )
      .toContain('{"FOO":"dev-value-long"}');
    expect(output).toContain("[serve] todo-app's development keys: FOO\n");
    // No file in the run's folder holds the value.
    const files = readdirSync(folder.dir, { recursive: true, withFileTypes: true }).filter(
      (entry) => entry.isFile(),
    );
    for (const file of files) {
      expect(readFileSync(join(file.parentPath, file.name), "utf8")).not.toContain(
        "dev-value-long",
      );
    }
    await stopRun(folder);
    expect(await serving).toBe(0);
  });

  it("builds the sandbox from the project's dev container at the base commit", async () => {
    // The base commit, as dispatch leaves it in the run's folder.
    const repo = join(root, "repo");
    mkdirSync(join(repo, ".devcontainer"), { recursive: true });
    writeFileSync(
      join(repo, ".devcontainer/devcontainer.json"),
      `{
        "build": { "dockerfile": "Dockerfile" },
        // the app's database, on the machine
        "initializeCommand": "printf '%s %s' \\"$DEV_NAME\\" \\"$DEV_PORT_BASE\\" > started; echo services up",
        "containerEnv": { "DB_URL": "postgres://host.docker.internal:\${localEnv:DEV_PORT_BASE}/db" },
      }`,
    );
    writeFileSync(join(repo, ".devcontainer/Dockerfile"), "ARG BASE_IMAGE\nFROM ${BASE_IMAGE}\n");
    const git = (...args: string[]) =>
      execFileSync(
        "git",
        ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@example.com", ...args],
        {
          encoding: "utf8",
        },
      ).trim();
    git("init", "-q", "-b", "staging");
    git("add", "-A");
    git("commit", "-q", "-m", "base");
    const folder = runFolder(join(root, "runs"), "todo-app-run");
    writeFileSync(
      folder.pack,
      execFileSync(
        "sh",
        ["-c", "git rev-list --objects --no-walk HEAD | git pack-objects -q --stdout"],
        { cwd: repo },
      ),
    );
    writeFileSync(folder.base, `${git("rev-parse", "HEAD")}\n`);

    let output = "";
    const serving = serveRun("todo-app-run", runtime(), env, (text) => (output += text));
    await expect
      .poll(
        () =>
          existsSync(join(bin, "workerd.env"))
            ? readFileSync(join(bin, "workerd.env"), "utf8")
            : "",
        {
          timeout: 30_000,
        },
      )
      .toMatch(/"DB_URL":"postgres:\/\/host\.docker\.internal:56\d{3}\/db"/);
    const { DEV_PORT_BASE } = JSON.parse(readFileSync(folder.dev, "utf8"));
    expect(readFileSync(join(bin, "workerd.env"), "utf8")).toContain(
      `postgres://host.docker.internal:${DEV_PORT_BASE}/db`,
    );
    // The fake docker has every image, so the project's is reused; the run's sandbox starts from it.
    expect(output).toMatch(
      /the project's dev container image or-dev-project:[0-9a-f]{16} is built already/,
    );
    expect(readFileSync(folder.config, "utf8")).toMatch(/image = "or-dev-project:[0-9a-f]{16}"/);
    expect(output).toMatch(/DEV_NAME=todo-app-run-[0-9a-f]{4} DEV_PORT_BASE=56\d{3}/);
    // initializeCommand ran in the checkout before workerd, with the run's values.
    const { DEV_NAME } = JSON.parse(readFileSync(folder.dev, "utf8"));
    expect(readFileSync(join(folder.project, "started"), "utf8")).toBe(
      `${DEV_NAME} ${DEV_PORT_BASE}`,
    );
    expect(output.indexOf("services up")).toBeLessThan(output.indexOf("workerd says hello"));
    await stopRun(folder);
    expect(await serving).toBe(0);
  });

  it("shows a start failure, waits for Enter, and retries", async () => {
    const orchestrator = runtime();
    const folder = runFolder(join(root, "runs"), "todo-app-run");
    // Docker is stopped: the image build fails.
    tool(
      bin,
      "docker",
      '[ "$1" = build ] && [ -f "' +
        root +
        '/down" ] && { echo "Cannot connect to the Docker daemon" >&2; exit 1; }; [ "$1" = context ] && echo "unix:///var/run/docker.sock"; exit 0',
    );
    writeFileSync(join(root, "down"), "");
    let output = "";
    let enters = 0;
    let press: (() => void) | undefined;
    const serving = serveRun(
      "todo-app-run",
      orchestrator,
      env,
      (text) => (output += text),
      () => {
        enters += 1;
        return new Promise<boolean>((resolve) => (press = () => resolve(true)));
      },
    );
    await expect.poll(() => press !== undefined, { timeout: 30_000 }).toBe(true);
    expect(output).toContain("Cannot connect to the Docker daemon");
    expect(output).toContain("Press Enter to try again.");
    expect(readFileSync(folder.failure, "utf8")).toContain("Cannot connect to the Docker daemon");
    // Enter starts again, and the failure file goes.
    rmSync(join(root, "down"));
    press!();
    await expect.poll(() => existsSync(folder.pid), { timeout: 30_000 }).toBe(true);
    expect(existsSync(folder.failure)).toBe(false);
    expect(enters).toBe(1);
    await expect.poll(() => existsSync(join(bin, "workerd.env")), { timeout: 30_000 }).toBe(true);
    await stopRun(folder);
    expect(await serving).toBe(0);
  });

  it("throws the failure when no one can press Enter", async () => {
    rmSync(join(root, "runs/secrets.enc.env"));
    await expect(
      serveRun(
        "todo-app-run",
        runtime(),
        env,
        () => {},
        async () => false,
      ),
    ).rejects.toThrow(/No .*secrets\.enc\.env/);
  });

  it("ends without recreating a run folder that was removed", async () => {
    rmSync(join(root, "runs/secrets.enc.env"));
    const folder = runFolder(join(root, "runs"), "todo-app-run");
    mkdirSync(folder.dir, { recursive: true });
    rmSync(folder.dir, { recursive: true, force: true });
    let asked = false;
    await expect(
      serveRun(
        "todo-app-run",
        runtime(),
        env,
        () => {},
        async () => {
          asked = true;
          return true;
        },
      ),
    ).rejects.toThrow(/No .*secrets\.enc\.env/);
    expect(asked).toBe(false);
    expect(existsSync(folder.dir)).toBe(false);
  });

  it("stops before building when a secret is missing", async () => {
    writeFileSync(join(bin, "secrets.json"), '{"GITHUB_TOKEN":"g"}');
    await expect(serveRun("todo-app-run", runtime(), env, () => {})).rejects.toThrow(
      /secrets\.enc\.env has no CLAUDE_CODE_OAUTH_TOKEN\. Store it with ctrl secrets set CLAUDE_CODE_OAUTH_TOKEN\.$/,
    );
    rmSync(join(root, "runs/secrets.enc.env"));
    await expect(serveRun("todo-app-run", runtime(), env, () => {})).rejects.toThrow(
      /^No .*secrets\.enc\.env\. Store the runner's secrets with ctrl secrets set\.$/,
    );
    expect(
      existsSync(join(bin, "calls.log")) && calls().some((call) => call.startsWith("pnpm")),
    ).toBe(false);
  });

  it("leaves a process that is not the run's workerd alone, and still removes the folder", async () => {
    const folder = runFolder(join(root, "runs"), "todo-app-run");
    mkdirSync(folder.dir, { recursive: true });
    const other = spawn("sleep", ["30"]);
    writeFileSync(folder.pid, `${other.pid}\n`);
    await stopRun(folder);
    expect(other.exitCode).toBeNull();
    expect(other.killed).toBe(false);
    expect(existsSync(folder.dir)).toBe(false);
    other.kill();
  });
});

describe("limiting a run's sandbox when it starts", () => {
  const limits = { cpus: 2.7, memoryBytes: 2 ** 30, workers: 2 };
  const watch = async (apply: () => Promise<void>) => {
    const controller = new AbortController();
    const recorded: { name: string; attributes: Record<string, unknown>; error?: unknown }[] = [];
    let output = "";
    let attempts = 0;
    const done = applyWhenStarted({
      runId: "todo-app-run",
      limits,
      env: {},
      write: (text) => (output += text),
      record: (name, _start, attributes, error) => recorded.push({ name, attributes, error }),
      signal: controller.signal,
      // The runner names no container at first, then one that runs.
      container: async () => (++attempts < 2 ? undefined : "workerd-runner-Run-abc"),
      running: async () => "abc123",
      apply,
      pollMs: 5,
    });
    await vi.waitFor(() => expect(recorded).toHaveLength(1));
    // It does not limit the same container again.
    await new Promise((resolve) => setTimeout(resolve, 50));
    controller.abort();
    await done;
    return { recorded, output };
  };

  it("records the limits applied on the run's trace", async () => {
    const { recorded, output } = await watch(async () => {});
    expect(recorded).toEqual([
      {
        name: "sandbox limits",
        attributes: {
          "or.run.id": "todo-app-run",
          "or.container": "workerd-runner-Run-abc",
          "or.limits.cpus": 2.7,
          "or.limits.memory_bytes": 2 ** 30,
          "or.limits.or_cpus": 2,
        },
        error: undefined,
      },
    ]);
    expect(output).toContain("limited the sandbox workerd-runner-Run-abc to 2.7 CPUs and 1024 MiB");
  });

  it("shows and records a failed docker update, and goes on", async () => {
    const { recorded, output } = await watch(async () => {
      throw new Error("docker update failed: no such container");
    });
    expect(output).toContain(
      "could not limit the sandbox workerd-runner-Run-abc; the run goes on without: docker update failed: no such container",
    );
    expect(recorded).toHaveLength(1);
    expect((recorded[0].error as Error).message).toContain("no such container");
  });
});
