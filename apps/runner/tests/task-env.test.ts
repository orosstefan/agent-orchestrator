import { describe, expect, it } from "vitest";
import { sandboxEnv, taskEnv } from "../src/task-env.ts";

describe("a task's environment", () => {
  it("passes the run's base commit as NX_BASE to the check and to agent turns, never NX_HEAD", () => {
    expect(taskEnv("abc123")).toEqual({ NX_BASE: "abc123" });
    expect(taskEnv("abc123", "login")).toEqual({
      NX_BASE: "abc123",
      OR_AGENT_LOGIN: "login",
      OR_AGENT_ENV: '{"CLAUDE_CODE_MAX_RETRIES":"15","API_TIMEOUT_MS":"600000"}',
    });
  });
});

describe("the sandbox container's environment", () => {
  it("sizes Nx and vitest to the CPU limit", () => {
    expect(sandboxEnv("2")).toEqual({ OR_CPUS: "2", NX_PARALLEL: "2", VITEST_MAX_WORKERS: "2" });
  });

  it("sets nothing when the limit is unknown", () => {
    expect(sandboxEnv(undefined)).toEqual({});
    expect(sandboxEnv("2", "http://100.64.0.7:56019")).toMatchObject({
      OR_PREVIEW_URL: "http://100.64.0.7:56019",
    });
    expect(sandboxEnv("2")).not.toHaveProperty("OR_PREVIEW_URL");
    expect(sandboxEnv(undefined, "")).toEqual({});
    expect(sandboxEnv("")).toEqual({});
  });
});
