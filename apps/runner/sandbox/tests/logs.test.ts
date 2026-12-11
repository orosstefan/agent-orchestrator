import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { sandbox } from "./sandbox.ts";

describe("or-sandbox logs", () => {
  const boxes: ReturnType<typeof sandbox>[] = [];
  afterEach(() => boxes.splice(0).forEach((box) => box.cleanup()));
  const make = () => boxes[boxes.push(sandbox()) - 1];

  const list = (tar: Buffer) =>
    spawnSync("tar", ["-tf", "-"], { input: tar, encoding: "utf8" })
      .stdout.split("\n")
      .filter((name) => name && !name.endsWith("/"))
      .map((name) => name.replace(/^\.\//, ""))
      .sort();

  it("prints a tar of /workspace/logs/", () => {
    const box = make();
    mkdirSync(join(box.ws, "logs/tasks"), { recursive: true });
    mkdirSync(join(box.ws, "logs/sessions"), { recursive: true });
    writeFileSync(join(box.ws, "logs/checks.log"), "checking\n");
    writeFileSync(join(box.ws, "logs/tasks/check-1.log"), "ok\n");
    writeFileSync(join(box.ws, "logs/sessions/build-1.claude.jsonl"), "{}\n");
    const { status, stdout, error } = box.runRaw(["logs"]);
    expect({ status, error }).toEqual({ status: 0, error: "" });
    expect(list(stdout)).toEqual([
      "checks.log",
      "sessions/build-1.claude.jsonl",
      "tasks/check-1.log",
    ]);
    const out = mkdtempSync(join(tmpdir(), "or-logs-"));
    spawnSync("tar", ["-xf", "-", "-C", out], { input: stdout });
    expect(readFileSync(join(out, "tasks/check-1.log"), "utf8")).toBe("ok\n");
    rmSync(out, { recursive: true, force: true });
  });

  it("prints an empty tar before anything was logged", () => {
    const { status, stdout } = make().runRaw(["logs"]);
    expect(status).toBe(0);
    expect(list(stdout)).toEqual([]);
  });
});
