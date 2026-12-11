// ctrl's entry point, run as a process: its routing, usage, exit statuses, and streams. Every
// other test calls a command's handler in-process, so a change to a command reruns only the tests
// that import it; this file is the one that starts ctrl, and it checks that no other does.
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { issueCommands, otherCommands } from "../src/commands.ts";
import { commands } from "../src/commands/index.ts";

const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const tests = fileURLToPath(new URL(".", import.meta.url));
const root = mkdtempSync(join(tmpdir(), "ctrl-cli-"));
const env = {
  PATH: process.env.PATH,
  HOME: root,
  XDG_STATE_HOME: join(root, "state"),
  OR_PROJECT_ROOTS: root,
  DO_NOT_TRACK: "1",
};
const ctrl = (args: string[], input?: string) =>
  spawnSync(process.execPath, [cli, ...args], { cwd: root, env, input, encoding: "utf8" });

afterAll(() => rmSync(root, { recursive: true, force: true }));

describe("ctrl", () => {
  it("prints its usage for --help", () => {
    const result = ctrl(["--help"]);
    expect(result.status).toBe(0);
    expect(result.stdout).toMatch(/^Usage:\n {2}ctrl check/);
  });

  it("prints its usage and exits 2 for no command, an unknown one, or arguments none takes", () => {
    for (const args of [[], ["nonsense"], ["toString"], ["close", "todo-app"]]) {
      const result = ctrl(args);
      expect(result.status, args.join(" ")).toBe(2);
      expect(result.stderr).toMatch(/^Usage:/);
    }
  });

  it("routes each command to a handler that loads, and lists it for the recorder", async () => {
    // Each command is on one of the two lists the recorder test reads.
    const listed = new Set<string>([
      ...issueCommands.map((name) => name.split(" ")[0]),
      ...otherCommands,
    ]);
    expect(Object.keys(commands).filter((name) => !listed.has(name))).toEqual([]);
    for (const [name, load] of Object.entries(commands)) {
      expect(typeof (await load()), name).toBe("function");
    }
  });

  it("runs a command with its own streams and environment", () => {
    const result = ctrl(["projects"]);
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ projects: [], roots: [root] });
  });

  it("reads stdin, and prints a command's error with status 1", () => {
    const result = ctrl(["draft", "-"], "not JSON");
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/^ctrl: /);
  });

  it("is the only test that starts ctrl as a process", () => {
    const files = (dir: string): string[] =>
      readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
        entry.isDirectory()
          ? files(join(dir, entry.name))
          : entry.name.endsWith(".ts")
            ? [relative(tests, join(dir, entry.name))]
            : [],
      );
    // The remote host's runtime ctrl is the one other: it stands for another machine's process.
    const allowed = ["cli.test.ts", "fixtures/world.ts", "fixtures/host-tools.ts"];
    const starting = files(tests).filter(
      (file) =>
        !allowed.includes(file) &&
        /new URL\([^)]*\bcli\.ts|\{ cli\b|\bcli, /.test(readFileSync(join(tests, file), "utf8")),
    );
    expect(starting).toEqual([]);
  });
});
