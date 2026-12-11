import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { activeRunIds } from "../src/run-host.ts";
import { describe, expect, it } from "vitest";
import { defaultMaxRuns, limitsFor, maxRuns, updateArgs } from "../src/limits.ts";

const GiB = 2 ** 30;

describe("the host's cap", () => {
  it("is OR_MAX_RUNS, 3 when unset", () => {
    expect(maxRuns({})).toBe(defaultMaxRuns);
    expect(defaultMaxRuns).toBe(3);
    expect(maxRuns({ OR_MAX_RUNS: " 2 " })).toBe(2);
  });

  it("must be a positive integer", () => {
    for (const bad of ["0", "-1", "1.5", "two", "3x"]) {
      expect(() => maxRuns({ OR_MAX_RUNS: bad })).toThrow("OR_MAX_RUNS must be a positive integer");
    }
  });
});

describe("a sandbox's limits", () => {
  it("divide the Docker VM by the cap, CPUs to one decimal", () => {
    expect(limitsFor({ cpus: 8, memoryBytes: 8 * GiB }, 3)).toEqual({
      cpus: 2.7,
      memoryBytes: Math.floor((8 * GiB) / 3),
      workers: 2,
    });
    expect(limitsFor({ cpus: 8, memoryBytes: 8 * GiB }, 2)).toEqual({
      cpus: 4,
      memoryBytes: 4 * GiB,
      workers: 4,
    });
  });

  it("give at least one CPU, and OR_CPUS the CPU limit rounded down", () => {
    expect(limitsFor({ cpus: 2, memoryBytes: GiB }, 5)).toMatchObject({ cpus: 1, workers: 1 });
    expect(limitsFor({ cpus: 7, memoryBytes: GiB }, 2)).toMatchObject({ cpus: 3.5, workers: 3 });
  });

  it("set memory and swap equal, so the sandbox has no swap", () => {
    const limits = limitsFor({ cpus: 4, memoryBytes: 4 * GiB }, 2);
    expect(updateArgs("box", limits)).toEqual([
      "update",
      "--cpus",
      "2",
      "--memory",
      String(2 * GiB),
      "--memory-swap",
      String(2 * GiB),
      "box",
    ]);
  });
});

describe("the runs a host holds", () => {
  it("are the run folders in its runner folder", () => {
    const dir = mkdtempSync(join(tmpdir(), "ehr-"));
    try {
      mkdirSync(join(dir, "todo-app-run"));
      mkdirSync(join(dir, "other-run"));
      mkdirSync(join(dir, "project-secrets"));
      writeFileSync(join(dir, "secrets.enc.env"), "x");
      expect(activeRunIds(dir)).toEqual(["other-run", "todo-app-run"]);
      expect(activeRunIds(join(dir, "missing"))).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
