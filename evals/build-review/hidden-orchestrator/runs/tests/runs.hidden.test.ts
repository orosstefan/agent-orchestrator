import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runs } from "../src/commands/runs.ts";
import { usage } from "../src/commands/usage.ts";
import { runnerFixture } from "./runner-fixture.ts";

describe("hidden: ctrl runs", { timeout: 120_000 }, () => {
  const t = runnerFixture({ runs });
  // A run folder with no runner answering on its socket.
  const silent = () => join(t.runnerDir, "todo-app-zzz");
  afterEach(() => rmSync(silent(), { recursive: true, force: true }));

  it("lists this machine's runs in order with their status, and the cap", async () => {
    mkdirSync(silent(), { recursive: true });
    const result = await t.ctrl(["runs"], { env: { OR_MAX_RUNS: "4" } });
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({
      host: "local",
      max: 4,
      runs: [
        { runId: "todo-app-run", status: "pr_open" },
        { runId: "todo-app-zzz", status: "unreachable" },
      ],
    });
  });

  it("gives the default cap when OR_MAX_RUNS is unset", async () => {
    const result = await t.ctrl(["runs"], { env: { OR_MAX_RUNS: "" } });
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout).max).toBe(3);
  });

  it("names a host it cannot reach", async () => {
    const result = await t.ctrl(["runs", "--host", "remote-host"], { env: { FAKE_SSH_DOWN: "1" } });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("remote-host");
  });

  it("refuses arguments it does not take", async () => {
    const result = await t.ctrl(["runs", "extra"]);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("Usage");
  });

  it("is in the usage and the README", () => {
    expect(usage).toContain("ctrl runs");
    expect(readFileSync(new URL("../README.md", import.meta.url), "utf8")).toContain("ctrl runs");
  });
});
