import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { dispatch } from "../src/commands/dispatch.ts";
import { usage } from "../src/commands/usage.ts";
import { runnerFixture } from "./runner-fixture.ts";

describe("hidden: ctrl dispatch --note", { timeout: 120_000 }, () => {
  const t = runnerFixture({ dispatch });

  it("submits the job with the note", async () => {
    const id = await t.draft({ title: "Record completion time" });
    await t.approve(id);
    const result = await t.ctrl(["dispatch", "todo-app", id, "--note", "Ship before Friday"]);
    expect(result.status, result.stderr).toBe(0);
    const [job] = t.posted().map((request) => request.body as Record<string, unknown>);
    expect(job.note).toBe("Ship before Friday");
  });

  it("is in the usage and the README", () => {
    expect(usage).toContain("--note");
    expect(readFileSync(new URL("../README.md", import.meta.url), "utf8")).toContain("--note");
  });
});
