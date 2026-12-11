import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { integrationRun, testRuns } from "../src/check.ts";
import { calls, fakeTool } from "./fakes.ts";
import { check } from "../src/commands/check.ts";
import { test } from "../src/commands/test.ts";
import { runCtrl } from "./fixtures/in-process.ts";

const orchestratorRoot = fileURLToPath(new URL("..", import.meta.url)).replace(/\/$/, "");

describe("ctrl check", () => {
  let root: string;
  let orchestrator: string;
  let bin: string;

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "ctrl-check-")));
    orchestrator = join(root, "orchestrator");
    bin = join(root, "bin");
    mkdirSync(bin);
    mkdirSync(orchestrator);
  });

  afterEach(() => rmSync(root, { recursive: true, force: true }));

  // From any directory, as an agent would run it; the fake nx records where it ran.
  const ctrl = (args: string[], env: NodeJS.ProcessEnv = {}) =>
    runCtrl({ check, test }, args, {
      cwd: root,
      env: { PATH: `${bin}:${process.env.PATH}`, HOME: root, CTRL_ROOT: orchestrator, ...env },
    });
  const git = (...args: string[]) =>
    spawnSync("git", args, {
      cwd: orchestrator,
      encoding: "utf8",
      env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", HOME: root },
    }).stdout.trim();
  const commit = (file: string) => {
    writeFileSync(join(orchestrator, file), file);
    git("add", file);
    git("-c", "user.name=T", "-c", "user.email=t@example.test", "commit", "-q", "-m", file);
    return git("rev-parse", "HEAD");
  };

  it("checks what a branch changed since main, in the orchestrator, and exits with its status", async () => {
    git("init", "-q", "-b", "main");
    const base = commit("a");
    git("switch", "-q", "-c", "feature");
    commit("b");
    fakeTool(bin, "nx", `echo "in $PWD, NX_HEAD=\${NX_HEAD:-unset}"; exit 3`);
    const result = await ctrl(["check"], { NX_HEAD: "abc" });
    expect(calls(bin)).toEqual([`nx affected -t check,integration,runtime --base=${base}`]);
    // Unset, Nx compares with the working tree, so uncommitted edits count.
    expect(result.stdout).toBe(`in ${orchestrator}, NX_HEAD=unset\n`);
    expect(result.stderr).toBe(`ctrl check: what changed since ${base.slice(0, 7)}\n`);
    expect(result.status).toBe(3);
  });

  it("checks the uncommitted work on main", async () => {
    git("init", "-q", "-b", "main");
    commit("a");
    const head = commit("b");
    fakeTool(bin, "nx");
    expect((await ctrl(["check"])).status).toBe(0);
    expect(calls(bin)).toEqual([`nx affected -t check,integration,runtime --base=${head}`]);
  });

  it("checks every project with --all, or without a merge base with main", async () => {
    fakeTool(bin, "nx");
    const result = await ctrl(["check"]);
    expect(result.stderr).toBe("ctrl check: every project: no merge base with main\n");
    git("init", "-q", "-b", "main");
    commit("a");
    expect((await ctrl(["check", "--all"])).stderr).toBe("ctrl check: every project\n");
    expect(calls(bin)).toEqual([
      "nx run-many -t check,integration,runtime",
      "nx run-many -t check,integration,runtime",
    ]);
  });

  it("runs the runner's integration suite with --integration", async () => {
    fakeTool(bin, "nx");
    const result = await ctrl(["check", "--integration"]);
    expect(result.status, result.stderr).toBe(0);
    expect(calls(bin)).toEqual(["nx integration runner --skip-nx-cache"]);
  });

  it("rejects anything else", async () => {
    fakeTool(bin, "nx");
    expect((await ctrl(["check", "--fast"])).status).toBe(2);
    expect(calls(bin)).toEqual([]);
  });
});

describe("ctrl test", () => {
  const root = "/h";
  const related = ["related", "--run", "--passWithNoTests"];

  it("runs a spec in the suite that owns it, from wherever it is named", async () => {
    expect(testRuns(["tests/run-tab.test.ts"], root, root)).toEqual([
      [...related, "--dir", "tests", "/h/tests/run-tab.test.ts"],
    ]);
    expect(testRuns(["lifecycle.test.ts"], root, "/h/packages/run-protocol/tests")).toEqual([
      [
        ...related,
        "--root",
        "packages/run-protocol",
        "/h/packages/run-protocol/tests/lifecycle.test.ts",
      ],
    ]);
    // The sandbox's project sits inside the runner's folder but is its own suite.
    expect(testRuns(["apps/runner/sandbox/tests/watch.test.ts"], root, root)).toEqual([
      [...related, "--root", "apps/runner/sandbox", "/h/apps/runner/sandbox/tests/watch.test.ts"],
    ]);
  });

  it("runs every spec that imports a source file, in every suite", async () => {
    const runs = testRuns(["packages/run-protocol/src/lifecycle.ts"], root, root);
    expect(runs.map((args) => args.slice(3, -1))).toEqual([
      ["--root", "apps/runner/sandbox"],
      ["--root", "apps/runner", "--config", "tests/vitest.config.ts"],
      ["--root", "packages/mux"],
      ["--root", "packages/run-protocol"],
      ["--dir", "tests"],
    ]);
    expect(runs.every((args) => args.at(-1) === "/h/packages/run-protocol/src/lifecycle.ts")).toBe(
      true,
    );
  });

  it("passes --name to Vitest's test-name filter", async () => {
    expect(testRuns(["tests/run-tab.test.ts"], root, root, "shows steps")).toEqual([
      [...related, "--dir", "tests", "-t", "shows steps", "/h/tests/run-tab.test.ts"],
    ]);
  });

  it("runs integration specs apart, in their config, and refuses other files", async () => {
    const spec = "apps/runner/tests/integration/runs.test.ts";
    expect(testRuns([spec], root, root)).toEqual([]);
    expect(integrationRun([spec], root, root, "flake")).toEqual([
      "run",
      "--root",
      "apps/runner",
      "--config",
      "tests/vitest.integration.config.ts",
      "-t",
      "flake",
      `/h/${spec}`,
    ]);
    expect(integrationRun(["tests/run-tab.test.ts"], root, root)).toBeUndefined();
    expect(() => integrationRun(["apps/runner/tests/integration/fixture.ts"], root, root)).toThrow(
      "is not an integration spec.",
    );
    expect(() => testRuns(["/elsewhere/a.ts"], root, root)).toThrow(
      "/elsewhere/a.ts is not in the orchestrator at /h.",
    );
  });

  it("stops an integration run without Docker before building", async () => {
    const bin = realpathSync(mkdtempSync(join(tmpdir(), "ctrl-test-")));
    fakeTool(bin, "docker", "exit 1");
    fakeTool(bin, "nx");
    fakeTool(bin, "vitest");
    const result = await runCtrl({ test }, ["test", "apps/runner/tests/integration/runs.test.ts"], {
      cwd: orchestratorRoot,
      env: { PATH: `${bin}:${process.env.PATH}`, HOME: bin, CTRL_ROOT: orchestratorRoot },
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("The integration tests need Docker running.");
    expect(calls(bin)).toEqual(["docker info"]);
    rmSync(bin, { recursive: true, force: true });
  });

  it("builds, then runs the integration spec after the unit specs, and fails if either fails", async () => {
    const bin = realpathSync(mkdtempSync(join(tmpdir(), "ctrl-test-")));
    fakeTool(bin, "docker");
    fakeTool(bin, "nx");
    fakeTool(bin, "vitest", '[[ "$*" == *--dir* ]] && exit 4; exit 0');
    const args = ["test", "tests/check.test.ts", "apps/runner/tests/integration/runs.test.ts"];
    const result = await runCtrl({ test }, [...args, "--name", "flake"], {
      cwd: orchestratorRoot,
      env: { PATH: `${bin}:${process.env.PATH}`, HOME: bin, CTRL_ROOT: orchestratorRoot },
    });
    expect(result.status, result.stderr).toBe(4);
    expect(calls(bin).map((call) => call.split(" ").slice(0, 2).join(" "))).toEqual([
      "docker info",
      "vitest related",
      "nx build",
      "vitest run",
    ]);
    rmSync(bin, { recursive: true, force: true });
  });

  it("runs vitest in the orchestrator and exits with the first failure", async () => {
    const bin = realpathSync(mkdtempSync(join(tmpdir(), "ctrl-test-")));
    fakeTool(bin, "vitest", '[[ "$*" == *--dir* ]] && exit 4; exit 0');
    const result = await runCtrl({ test }, ["test", "packages/mux/src/index.ts"], {
      cwd: orchestratorRoot,
      env: { PATH: `${bin}:${process.env.PATH}`, HOME: bin, CTRL_ROOT: orchestratorRoot },
    });
    expect(result.status, result.stderr).toBe(4);
    expect(calls(bin)).toHaveLength(5);
    rmSync(bin, { recursive: true, force: true });
  });
});
