import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { issues as issuesCommand } from "../src/commands/issues.ts";
import { runCtrl } from "./fixtures/in-process.ts";

describe("ctrl issues", () => {
  let root: string;
  let workspace: string;
  let bin: string;

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "ctrl-issues-")));
    workspace = join(root, "reading-list");
    bin = join(root, "bin");
    mkdirSync(join(workspace, ".beads"), { recursive: true });
    writeFileSync(join(workspace, ".beads", "metadata.json"), "{}");
    mkdirSync(bin);
    // A folder with a slug name but no store is no project.
    mkdirSync(join(root, "no-store"));
  });

  afterEach(() => rmSync(root, { recursive: true, force: true }));

  const issues = (project: string, env: NodeJS.ProcessEnv = {}, extra: string[] = []) =>
    runCtrl({ issues: issuesCommand }, ["issues", project, ...extra], {
      cwd: root,
      env: { PATH: bin, OR_PROJECT_ROOTS: root, ...env },
    });

  const fakeBd = () =>
    writeFileSync(
      join(bin, "bd"),
      '#!/bin/sh\nprintf "%s\\n" "$PWD" "$BEADS_DIR" "${BD_DB:-}" "${BEADS_DB:-}" "$@"\nexit 7\n',
      { mode: 0o755 },
    );

  it("runs bd list --pretty in the project's workspace and preserves its exit code", async () => {
    fakeBd();
    const result = await issues("reading-list", {
      BEADS_DIR: root,
      BD_DB: "wrong",
      BEADS_DB: "also wrong",
    });
    expect(result.status).toBe(7);
    expect(result.stdout.split("\n")).toEqual([
      workspace,
      join(workspace, ".beads"),
      "",
      "",
      "list",
      "--pretty",
      "",
    ]);
  });

  it("passes --watch through for a live list", async () => {
    fakeBd();
    const result = await issues("reading-list", {}, ["--watch"]);
    expect(result.status).toBe(7);
    expect(result.stdout.split("\n").slice(4)).toEqual(["list", "--pretty", "--watch", ""]);
  });

  it("rejects unknown options", async () => {
    const result = await issues("reading-list", {}, ["--flat"]);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("Usage:");
  });

  it("reports an unknown project", async () => {
    const result = await issues("garden");
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("ctrl: Unknown project garden");
  });

  it("treats a folder without a store as no project", async () => {
    const result = await issues("no-store");
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("ctrl: Unknown project no-store. Known projects: reading-list");
  });

  it("reports a missing bd executable", async () => {
    const result = await issues("reading-list");
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("Could not find bd on PATH");
  });
});
