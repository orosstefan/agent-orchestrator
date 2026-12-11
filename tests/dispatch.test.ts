import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { dispatch } from "../src/commands/dispatch.ts";
import { calls } from "./fakes.ts";
import { runnerFixture } from "./runner-fixture.ts";

// The commits in a submitted base pack, unpacked into a new repository under `root`.
const packedCommits = (root: string, pack: string) => {
  const dir = mkdtempSync(join(root, "pack-"));
  const git = (args: string[], input?: Buffer) =>
    spawnSync("git", args, { cwd: dir, input, encoding: "utf8" }).stdout.trim();
  git(["init", "-q"]);
  git(["index-pack", "--stdin"], Buffer.from(pack, "base64"));
  return git(["cat-file", "--batch-all-objects", "--batch-check=%(objecttype) %(objectname)"])
    .split("\n")
    .filter((line) => line.startsWith("commit "))
    .map((line) => line.slice("commit ".length));
};

// ctrl dispatch submits an approved, ready issue to its own run's runner and opens its workspace.
describe("ctrl dispatch", { timeout: 60_000 }, () => {
  const t = runnerFixture({ dispatch });
  const { approve, bd, commit, ctrl, draft, orchestrator, issue, posted, sh } = t;

  it("submits the approved issue, marks it building, and opens the run's workspace", async () => {
    const id = await draft({ title: "Record completion time" });
    await approve(id);
    // The project's store gets ctrl's statuses, next to its own.
    bd(["config", "set", "status.custom", "triage:wip"]);
    const result = await ctrl(["dispatch", "todo-app", id]);
    expect(result.status, result.stderr).toBe(0);
    const output = JSON.parse(result.stdout);
    expect(output).toMatchObject({ project: "todo-app", issue: id, host: "local", new: true });

    const [job] = posted().map((r) => r.body as Record<string, unknown>);
    const head = sh(t.store, "git", ["rev-parse", "HEAD"]);
    expect(job).toMatchObject({
      runId: output.runId,
      project: "todo-app",
      issue: id,
      title: "Record completion time",
      issueType: expect.any(String),
      ui: false,
      repo: "sample-owner/todo-app",
      baseBranch: "staging",
      baseCommit: head,
      check: "pnpm check",
      git: { name: "Test", email: "test@example.test" },
      builder: "claude",
      reviewer: "codex",
      resolver: "claude",
      repairs: 3,
    });
    expect(job.acceptance).toContain("Completing a task stores its completion time.");
    expect(output.runId).toMatch(new RegExp(`^todo-app-${id}-[0-9a-f]{8}$`));
    // The base pack is a snapshot of staging's commit: that commit alone, without its history.
    expect(sh(t.store, "git", ["rev-list", "--count", head])).not.toBe("1");
    expect(packedCommits(t.root, String(job.pack))).toEqual([head]);

    expect(bd(["config", "get", "status.custom"])).toBe("triage:wip,building:wip");
    expect(issue(id)).toMatchObject({
      status: "building",
      metadata: { run_id: output.runId, run_host: "local", run_workspace: "w9" },
    });
    const herdr = calls(t.bin).filter((line) => line.startsWith("herdr"));
    expect(herdr).toContain(
      `herdr workspace create --cwd ${t.store} --label [${id}] Record completion time --no-focus`,
    );
    expect(
      herdr
        .filter((line) => line.includes("tab create"))
        .map((line) => line.split("--label ")[1]?.split(" ")[0]),
    ).toEqual(["builder", "reviewer", "resolver", "checks", "dev", "shell", "workerd"]);
    // Every tab runs the ctrl of the run's runtime: the package of main's commit, built by Nix and
    // linked from the run's folder. None gets project roots, since no tab looks up projects or
    // closes the issue.
    const commit = sh(orchestrator(), "git", ["rev-parse", "main"]);
    const runtime = join(t.runnerDir, output.runId, "runtime");
    // The base commit waits in the run's folder for the workerd tab's dev container.
    expect(readFileSync(join(t.runnerDir, output.runId, "base"), "utf8")).toBe(`${head}\n`);
    expect(existsSync(join(t.runnerDir, output.runId, "base.pack"))).toBe(true);
    expect(t.runtimes()[output.runId]).toBe(commit);
    expect(calls(t.bin)).toContain(
      `nix build github:sample-owner/orchestrator/${commit}#runtime --out-link ${runtime}`,
    );
    // Nix fetched the private repository with the runner's token, given in its config.
    expect(readFileSync(join(t.bin, "nix-config.log"), "utf8")).toBe(
      "access-tokens = github.com=test-github-token\n",
    );
    const tab = (pane: string, command: string) =>
      `herdr pane run w9:${pane} OR_RUNNER_DIR='${t.runnerDir}' '${runtime}/bin/ctrl' run ${command}`;
    const run = `'${output.runId}'`;
    expect(herdr).toEqual(
      expect.arrayContaining([
        tab("p1", `follow ${run}`),
        tab("p2", `agent ${run} 'builder'`),
        tab("p3", `agent ${run} 'reviewer'`),
        tab("p4", `agent ${run} 'resolver'`),
        tab("p5", `logs ${run} 'checks'`),
        tab("p6", `logs ${run} 'dev'`),
        tab("p7", `shell ${run}`),
        // The run's own runner, which the fixture fakes.
        `herdr pane run w9:p8 OR_RUNNER_DIR='${t.runnerDir}' OR_MAX_RUNS=100 OR_PROJECT='todo-app' ${t.bin}/fake-workerd ${run}`,
      ]),
    );
    // It built the runtime before it opened the tabs.
    const log = calls(t.bin);
    expect(log.findIndex((line) => line.startsWith("nix build"))).toBeLessThan(
      log.findIndex((line) => line.includes("workspace create")),
    );
    // It waited for that runner, then submitted to it, on the run's socket.
    expect(t.runner.requests.map((r) => `${r.runId} ${r.method} ${r.path}`)).toEqual([
      `${output.runId} GET /health`,
      `${output.runId} POST /runs`,
    ]);
  });

  it("keeps a run on its runtime after main moves", async () => {
    const first = await draft({ title: "First run" });
    await approve(first);
    const one = JSON.parse((await ctrl(["dispatch", "todo-app", first])).stdout).runId;
    const oldCommit = t.runtimes()[one];
    const newCommit = t.moveMain();
    const second = await draft({ title: "Second run" });
    await approve(second);
    const two = JSON.parse((await ctrl(["dispatch", "todo-app", second])).stdout).runId;
    // The first run still uses its runtime; the second got the new main.
    expect(t.runtimes()[one]).toBe(oldCommit);
    expect(t.runtimes()[two]).toBe(newCommit);
    // Dispatching the first again keeps its runtime, not the new main, and builds nothing.
    bd(["update", first, "--status", "open"]);
    t.created = "exists";
    rmSync(join(t.bin, "calls.log"), { force: true });
    await ctrl(["dispatch", "todo-app", first]);
    expect(t.runtimes()[one]).toBe(oldCommit);
    expect(calls(t.bin).filter((line) => line.startsWith("nix build"))).toEqual([]);
    t.created = "new";
  });

  it("refuses the run and opens nothing when the runtime does not build", async () => {
    const id = await draft({ title: "Runtime that fails" });
    await approve(id);
    const result = await ctrl(["dispatch", "todo-app", id], {
      env: { NIX_BUILD_FAIL: "hash mismatch in fixed-output derivation" },
    });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("hash mismatch in fixed-output derivation");
    expect(calls(t.bin).filter((line) => line.includes("workspace create"))).toEqual([]);
    expect(posted()).toEqual([]);
  });

  it("prepares the runtime on the host that runs the run", async () => {
    const id = await draft({ title: "Run on remote-host" });
    await approve(id);
    const result = await ctrl(["dispatch", "todo-app", id, "--host", "remote-host"]);
    expect(result.status, result.stderr).toBe(0);
    const runId = JSON.parse(result.stdout).runId;
    const log = calls(t.bin);
    const commitOfMain = sh(orchestrator(), "git", ["rev-parse", "main"]);
    const prepared = log.findIndex((line) => /^ssh .* bash '-c' 'set -euo pipefail/.test(line));
    expect(prepared).toBeGreaterThan(-1);
    expect(prepared).toBeLessThan(log.findIndex((line) => line.includes("workspace create")));
    // remote-host has no orchestrator checkout: Nix built the commit the Mac picked there.
    expect(existsSync(join(t.root, "remote", "Spaces"))).toBe(false);
    expect(t.runtimes()[runId]).toBe(commitOfMain);
    // Every host step ran the ctrl of the run's runtime.
    expect(log).toContainEqual(
      expect.stringMatching(
        new RegExp(
          `^ssh -o BatchMode=yes remote-host sh -c .*${runId}.*/runtime/bin/ctrl.* sh 'host' 'wait'`,
        ),
      ),
    );
    // The project's path on remote-host is unknown: the workspace opens in the run's folder there.
    expect(log).toContainEqual(
      expect.stringContaining(
        `herdr --machine remote-host workspace create --cwd ${join(t.runnerDir, runId)} `,
      ),
    );
  });

  it("passes --repairs to the job and refuses values outside 0 to 10", async () => {
    const id = await draft({ title: "Sort by repairs" });
    await approve(id);
    for (const bad of ["11", "-1", "many", "1.5"]) {
      const refused = await ctrl(["dispatch", "todo-app", id, "--repairs", bad]);
      expect(refused.status).not.toBe(0);
      expect(refused.stderr).toContain("--repairs must be a whole number from 0 to 10");
    }
    const result = await ctrl(["dispatch", "todo-app", id, "--repairs", "0"]);
    expect(result.status, result.stderr).toBe(0);
    expect(posted()[0].body).toMatchObject({ repairs: 0 });
  });

  it("uses the chosen agents and reaches remote-host over SSH and Herdr's machine", async () => {
    const id = await draft({ title: "Sort by completion time" });
    await approve(id);
    const result = await ctrl([
      "dispatch",
      "todo-app",
      id,
      "--host",
      "remote-host",
      "--builder",
      "codex",
      "--reviewer",
      "claude",
      "--resolver",
      "codex",
    ]);
    expect(result.status, result.stderr).toBe(0);
    expect(posted()[0].body).toMatchObject({
      builder: "codex",
      reviewer: "claude",
      resolver: "codex",
    });
    // ctrl on remote-host waits for the run's runner and submits to it.
    for (const verb of [/'host' 'wait' '[^']+' '2'$/, /'host' 'call' '[^']+' 'POST' '\/runs'$/]) {
      expect(calls(t.bin)).toContainEqual(
        expect.stringMatching(
          new RegExp(
            `^ssh -o BatchMode=yes remote-host sh -c .*/runtime/bin/ctrl.* sh ${verb.source}`,
          ),
        ),
      );
    }
    expect(calls(t.bin)).toContainEqual(
      expect.stringContaining(
        `herdr --machine remote-host workspace create --cwd ${join(t.runnerDir, JSON.parse(result.stdout).runId)} `,
      ),
    );
    expect(issue(id).metadata?.run_host).toBe("remote-host");
    // remote-host has neither the projects nor the Beads store: its tabs keep their errors in
    // the run's folder there, and none is told where to close the issue.
    const runTab = calls(t.bin).find((line) =>
      line.startsWith("herdr --machine remote-host pane run w9:p1"),
    );
    expect(runTab).toContain("CTRL_SPANS_IN_RUN=1 ");
    expect(runTab).not.toContain("CTRL_FINISH_ON");
    expect(runTab).not.toContain("OR_PROJECT_ROOTS");
  });

  it("reuses the run and its workspace when dispatched again", async () => {
    const id = await draft({ title: "Show completed count" });
    await approve(id);
    t.created = "exists";
    const runId = JSON.parse((await ctrl(["dispatch", "todo-app", id])).stdout).runId;
    writeFileSync(
      join(t.bin, "workspaces.json"),
      JSON.stringify([{ workspace_id: "w9", label: "Renamed" }]),
    );
    rmSync(join(t.bin, "calls.log"));
    bd(["update", id, "--status", "open"]);
    const again = await ctrl(["dispatch", "todo-app", id]);
    expect(again.status, again.stderr).toBe(0);
    expect(JSON.parse(again.stdout)).toMatchObject({
      runId,
      new: false,
      workspace: "w9",
    });
    expect(calls(t.bin).some((line) => line.includes("workspace create"))).toBe(false);
  });

  it("sends the run number: the issue's dispatch spans so far, and one", async () => {
    const id = await draft({ title: "Count the runs" });
    await approve(id);
    expect((await ctrl(["dispatch", "todo-app", id])).status).toBe(0);
    t.created = "exists";
    bd(["update", id, "--status", "open"]);
    expect((await ctrl(["dispatch", "todo-app", id])).status).toBe(0);
    expect(posted().map((r) => (r.body as { runNumber: number }).runNumber)).toEqual([1, 2]);
    t.created = "new";
  });

  it("sends the dev server for a ui issue", async () => {
    const id = await draft({
      title: "Show a completion badge",
      preview: "Complete a task and look at its badge.",
    });
    await approve(id);
    const result = await ctrl(["dispatch", "todo-app", id]);
    expect(result.status, result.stderr).toBe(0);
    expect(posted()[0].body).toMatchObject({
      ui: true,
      dev: { command: "pnpm dev" },
    });
  });

  describe("the preview gateway", () => {
    const uiIssue = async (title: string) => {
      const id = await draft({ title, preview: "Look at the page." });
      await approve(id);
      return id;
    };
    const herdr = () => calls(t.bin).filter((line) => line.startsWith("herdr"));

    it("opens [previews] <host> with the gateway tab when none runs", async () => {
      const result = await ctrl(["dispatch", "todo-app", await uiIssue("Gateway starts")]);
      expect(result.status, result.stderr).toBe(0);
      const lines = herdr();
      expect(
        lines.some(
          (line) => line.includes("workspace create") && line.includes("--label [previews] local "),
        ),
      ).toBe(true);
      expect(
        lines.filter((line) => line.includes("pane run") && line.includes("preview serve")),
      ).toHaveLength(1);
      expect(lines.find((line) => line.includes("preview serve"))).toContain(
        `OR_RUNNER_DIR='${t.runnerDir}'`,
      );
    });

    it("leaves a running gateway as it is", async () => {
      writeFileSync(
        join(t.runnerDir, "preview.url"),
        `https://remote-host.ts.net\nTailscale\n${process.pid}\n`,
      );
      await ctrl(["dispatch", "todo-app", await uiIssue("Gateway runs")]);
      expect(herdr().some((line) => line.includes("preview serve"))).toBe(false);
    });

    it("starts the gateway when its link file is left by a process that is gone", async () => {
      writeFileSync(
        join(t.runnerDir, "preview.url"),
        `https://remote-host.ts.net\nTailscale\n${2 ** 22 + 1}\n`,
      );
      await ctrl(["dispatch", "todo-app", await uiIssue("Stale link")]);
      expect(herdr().filter((line) => line.includes("preview serve"))).toHaveLength(1);
    });

    it("reuses the [previews] workspace with a new gateway tab when the gateway is down", async () => {
      writeFileSync(join(t.bin, "workspaces.json"), JSON.stringify(["[previews] local"]));
      await ctrl(["dispatch", "todo-app", await uiIssue("Workspace exists")]);
      const lines = herdr();
      expect(lines.some((line) => line.includes("--label [previews] local "))).toBe(false);
      expect(lines.some((line) => line.includes("tab create --workspace w-[previews] local"))).toBe(
        true,
      );
      expect(lines.filter((line) => line.includes("preview serve"))).toHaveLength(1);
    });

    it("asks a remote host whether its gateway runs", async () => {
      const result = await ctrl([
        "dispatch",
        "todo-app",
        await uiIssue("Remote gateway"),
        "--host",
        "remote-host",
      ]);
      expect(result.status, result.stderr).toBe(0);
      expect(calls(t.bin).some((line) => /^ssh .*'host' 'preview'$/.test(line))).toBe(true);
    });

    it("does nothing for an issue without a preview", async () => {
      const id = await draft({ title: "No screen" });
      await approve(id);
      await ctrl(["dispatch", "todo-app", id]);
      expect(herdr().some((line) => line.includes("[previews]"))).toBe(false);
    });
  });

  it("installs only when the base has a package.json", async () => {
    const id = await draft({ title: "First feature" });
    await approve(id);
    expect((await ctrl(["dispatch", "todo-app", id])).status).toBe(0);
    expect(posted()[0].body).not.toHaveProperty("install");
    commit("package.json", '{"scripts":{"check":"true","dev":"vite"}}');
    t.runner.requests.length = 0;
    const next = await draft({ title: "Second feature" });
    await approve(next);
    expect((await ctrl(["dispatch", "todo-app", next])).status).toBe(0);
    expect(posted()[0].body).toMatchObject({ install: "pnpm install", check: "pnpm check" });
  });

  it("starts from GitHub's staging, whatever the local branch has", async () => {
    const id = await draft({ title: "Unpushed base" });
    await approve(id);
    const github = sh(t.store, "git", ["rev-parse", "staging"]);
    writeFileSync(join(t.store, "NOTES.md"), "local only\n");
    sh(t.store, "git", ["add", "NOTES.md"]);
    sh(t.store, "git", ["commit", "-q", "-m", "local"]);
    sh(t.store, "git", ["switch", "-q", "main"]);
    const result = await ctrl(["dispatch", "todo-app", id]);
    expect(result.status, result.stderr).toBe(0);
    const [job] = posted()
      .slice(-1)
      .map((request) => request.body as Record<string, string>);
    expect(job.baseCommit).toBe(github);
    expect(packedCommits(t.root, job.pack)).toEqual([github]);
    expect(sh(t.store, "git", ["rev-parse", "staging"])).not.toBe(github);
    sh(t.store, "git", ["switch", "-q", "staging"]);
    sh(t.store, "git", ["reset", "-q", "--hard", github]);
  });

  it("starts from a local commit with --base, without fetching staging", async () => {
    const id = await draft({ title: "Local base" });
    await approve(id);
    const github = sh(t.store, "git", ["rev-parse", "staging"]);
    writeFileSync(join(t.store, "LOCAL.md"), "local only\n");
    sh(t.store, "git", ["add", "LOCAL.md"]);
    sh(t.store, "git", ["commit", "-q", "-m", "local"]);
    const local = sh(t.store, "git", ["rev-parse", "HEAD"]);
    sh(t.store, "git", ["update-ref", "-d", "refs/or/github/staging"]);
    const result = await ctrl(["dispatch", "todo-app", id, "--base", local.slice(0, 10)]);
    expect(result.status, result.stderr).toBe(0);
    const job = posted().at(-1)!.body as Record<string, string>;
    expect(job.baseCommit).toBe(local);
    expect(job.baseBranch).toBe("staging");
    expect(packedCommits(t.root, job.pack)).toEqual([local]);
    // Nothing was fetched from GitHub.
    const fetched = spawnSync(
      "git",
      ["rev-parse", "--verify", "--quiet", "refs/or/github/staging"],
      {
        cwd: t.store,
        env: t.env,
      },
    );
    expect(fetched.status).not.toBe(0);
    sh(t.store, "git", ["reset", "-q", "--hard", github]);
  });

  it("refuses a --base that is not a commit of the project before creating anything", async () => {
    const id = await draft({ title: "Missing base" });
    await approve(id);
    const result = await ctrl(["dispatch", "todo-app", id, "--base", "f".repeat(40)]);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain(
      `--base ${"f".repeat(40)} is not a commit in todo-app's repository.`,
    );
    expect(posted()).toEqual([]);
    expect(issue(id).status).toBe("open");
    expect(calls(t.bin).filter((line) => line.startsWith("herdr workspace create"))).toEqual([]);
  });

  it("sends publish false with --no-publish, and no publish without it", async () => {
    const id = await draft({ title: "Without a PR" });
    await approve(id);
    const result = await ctrl(["dispatch", "todo-app", id, "--no-publish"]);
    expect(result.status, result.stderr).toBe(0);
    expect(posted()[0].body).toMatchObject({ publish: false });
    const other = await draft({ title: "With a PR" });
    await approve(other);
    expect((await ctrl(["dispatch", "todo-app", other])).status).toBe(0);
    expect(posted()[1].body).not.toHaveProperty("publish");
  });
});
