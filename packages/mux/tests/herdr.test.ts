import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createHerdr } from "../src/index.ts";

describe("Herdr adapter", () => {
  let bin: string;

  beforeEach(() => {
    bin = mkdtempSync(join(tmpdir(), "mux-herdr-"));
  });

  afterEach(() => rmSync(bin, { recursive: true, force: true }));

  const fakeHerdr = (script: string) => {
    writeFileSync(join(bin, "herdr"), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
    return createHerdr({ env: { PATH: bin } });
  };

  it("reads the Herdr version", () => {
    const mux = fakeHerdr('[ "$1" = --version ] && echo "herdr 0.9.5"');
    expect(mux.name).toBe("herdr");
    expect(mux.version()).toBe("0.9.5");
  });

  it("reports a missing executable", () => {
    const mux = createHerdr({ env: { PATH: bin } });
    expect(() => mux.version()).toThrow("Could not find herdr on PATH");
  });

  it("reports a failed command with its error output", () => {
    const mux = fakeHerdr('echo "socket unavailable" >&2; exit 3');
    expect(() => mux.version()).toThrow("herdr --version failed: socket unavailable");
  });

  it("rejects unexpected output", () => {
    const mux = fakeHerdr('echo "something else"');
    expect(() => mux.version()).toThrow("Unexpected herdr --version output");
  });
});

describe("Herdr workspaces and tabs", () => {
  let bin: string;
  let log: string;

  beforeEach(() => {
    bin = mkdtempSync(join(tmpdir(), "mux-herdr-"));
    log = join(bin, "calls.log");
    // Records each call and answers like Herdr's socket API.
    writeFileSync(
      join(bin, "herdr"),
      `#!/bin/sh
echo "$*" >> "${log}"
[ "$1" = --machine ] && shift 2
case "$1 $2" in
  "workspace create") echo '{"result":{"workspace":{"workspace_id":"w9"},"tab":{"tab_id":"w9:t1"},"root_pane":{"pane_id":"w9:p1"}}}' ;;
  "tab create") echo '{"result":{"tab":{"tab_id":"w9:t2"},"root_pane":{"pane_id":"w9:p2"}}}' ;;
  "workspace list") echo '{"result":{"workspaces":[{"workspace_id":"w9","label":"run-a"},{"workspace_id":"w1"}]}}' ;;
  "pane read") echo "line one" ;;
esac
`,
      { mode: 0o755 },
    );
  });

  afterEach(() => rmSync(bin, { recursive: true, force: true }));

  const calls = () => readFileSync(log, "utf8").trim().split("\n");

  it("opens a workspace with a labeled first tab, more tabs, and runs commands", () => {
    const mux = createHerdr({ env: { PATH: bin } });
    const workspace = mux.openWorkspace({ label: "run-a", cwd: "/repo", tab: "run" });
    expect(workspace).toEqual({ id: "w9", tab: { id: "w9:t1", paneId: "w9:p1" } });
    expect(mux.openTab({ workspace: "w9", label: "builder", cwd: "/repo" })).toEqual({
      id: "w9:t2",
      paneId: "w9:p2",
    });
    mux.run("w9:p2", "echo hi");
    expect(mux.read("w9:p2", 5)).toBe("line one");
    mux.paste("w9:p2", "two\nlines");
    mux.press("w9:p2", "Enter");
    mux.closeWorkspace("w9");
    expect(calls()).toEqual([
      "workspace create --cwd /repo --label run-a --no-focus",
      "tab rename w9:t1 run",
      "tab create --workspace w9 --cwd /repo --label builder --no-focus",
      "pane run w9:p2 echo hi",
      "pane read w9:p2 --source recent --lines 5",
      "pane send-text w9:p2 \x1b[200~two",
      "lines\x1b[201~",
      "pane send-keys w9:p2 Enter",
      "workspace close w9",
    ]);
  });

  it("lists workspaces", () => {
    expect(createHerdr({ env: { PATH: bin } }).workspaces()).toEqual([
      { id: "w9", label: "run-a" },
      { id: "w1", label: "" },
    ]);
  });

  it("sends every command to a saved machine", () => {
    createHerdr({ env: { PATH: bin }, machine: "remote-host" }).workspaces();
    expect(calls()).toEqual(["--machine remote-host workspace list"]);
  });

  it("rejects a response without the expected fields", () => {
    writeFileSync(join(bin, "herdr"), `#!/bin/sh\necho '{"result":{}}'\n`, { mode: 0o755 });
    const mux = createHerdr({ env: { PATH: bin } });
    expect(() => mux.openTab({ workspace: "w9", label: "x", cwd: "/" })).toThrow(
      "Herdr response has no tab.tab_id",
    );
  });
});
