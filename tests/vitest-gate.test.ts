import { describe, expect, it } from "vitest";
import { choosesTests, refuseWholeSuite } from "../vitest.gate.ts";

// The gate: in a run's sandbox, vitest runs only tests a command chooses.
describe("the vitest gate", () => {
  const vitest = ["node", "/repo/node_modules/vitest/vitest.mjs"];

  it.each([
    [["run"], false],
    [["run", "--root", "apps/runner", "--config", "tests/vitest.config.ts"], false],
    [["run", "--maxWorkers=2", "--dir", "tests"], false],
    [["run", "tests/close.test.ts"], true],
    [["related", "--run", "src/close.ts"], true],
    [["run", "--changed", "abc123", "--passWithNoTests"], true],
    [["run", "--changed=abc123"], true],
  ])("reads %j as choosing tests: %s", (args, chooses) => {
    expect(choosesTests(args)).toBe(chooses);
  });

  it("refuses a whole suite only where NX_BASE is set", () => {
    expect(() => refuseWholeSuite({ NX_BASE: "abc123" }, [...vitest, "run"])).toThrow(
      "pnpm test <file…>",
    );
    expect(() => refuseWholeSuite({}, [...vitest, "run"])).not.toThrow();
    expect(() =>
      refuseWholeSuite({ NX_BASE: "abc123" }, [...vitest, "run", "tests/close.test.ts"]),
    ).not.toThrow();
    expect(() =>
      refuseWholeSuite({ NX_BASE: "abc123" }, [...vitest, "run", "--changed", "abc123"]),
    ).not.toThrow();
  });
});
