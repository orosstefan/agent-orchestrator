import { describe, expect, it } from "vitest";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  maxSocketPath,
  previewLinkFile,
  previewPort,
  previewSocket,
  runFolder,
  runnerDirFor,
  isOwnersDevice,
  tailscaleIPv4,
} from "../src/run-host.ts";

describe("a run's device preview", () => {
  it("has its own socket and the last port of the run's block", () => {
    expect(previewSocket(runFolder("/runs", "r1"))).toBe("/runs/r1/preview.sock");
    expect(previewPort("56020")).toBe(56039);
    expect(previewPort(56000)).toBe(56019);
  });

  const withTailscale = (script: string, check: (env: NodeJS.ProcessEnv) => void) => {
    const bin = mkdtempSync(join(tmpdir(), "or-ts-"));
    try {
      writeFileSync(join(bin, "tailscale"), `#!/bin/sh\n${script}\n`);
      chmodSync(join(bin, "tailscale"), 0o755);
      check({ ...process.env, PATH: `${bin}:${process.env.PATH}` });
    } finally {
      rmSync(bin, { recursive: true, force: true });
    }
  };

  it("reads the host's Tailscale IPv4 address", () => {
    withTailscale('[ "$*" = "ip -4" ] && echo 100.101.102.103', (env) =>
      expect(tailscaleIPv4(env)).toBe("100.101.102.103"),
    );
  });

  it("has none when the tailscale executable is not on the PATH", () => {
    const empty = mkdtempSync(join(tmpdir(), "or-nots-"));
    try {
      expect(tailscaleIPv4({ ...process.env, PATH: empty })).toBeUndefined();
    } finally {
      rmSync(empty, { recursive: true, force: true });
    }
  });

  it("accepts only a peer whose Tailscale login is the host owner's", async () => {
    const script = `
case "$1" in
  status) echo '{"Self":{"UserID":7},"User":{"7":{"LoginName":"me@example.com"}}}';;
  whois) [ "$2" = "--json" ] || exit 2
  case "$3" in
    100.64.0.2) echo '{"UserProfile":{"LoginName":"me@example.com"}}';;
    100.64.0.9) echo '{"UserProfile":{"LoginName":"other@example.com"}}';;
    *) exit 1;;
  esac;;
esac`;
    const bin = mkdtempSync(join(tmpdir(), "or-ts-"));
    try {
      writeFileSync(join(bin, "tailscale"), `#!/bin/sh\n${script}\n`);
      chmodSync(join(bin, "tailscale"), 0o755);
      const env = { ...process.env, PATH: `${bin}:${process.env.PATH}` };
      expect(await isOwnersDevice(env, "100.64.0.2")).toBe(true);
      expect(await isOwnersDevice(env, "::ffff:100.64.0.2")).toBe(true);
      expect(await isOwnersDevice(env, "100.64.0.9")).toBe(false);
      expect(await isOwnersDevice(env, "100.64.0.77")).toBe(false);
      expect(await isOwnersDevice(env, undefined)).toBe(false);
      // Without tailscale at all, nothing is the owner's.
      expect(await isOwnersDevice({ ...process.env, PATH: "/nonexistent" }, "100.64.0.2")).toBe(
        false,
      );
    } finally {
      rmSync(bin, { recursive: true, force: true });
    }
  });

  it("has none when Tailscale is not running, or prints an address outside its range", () => {
    withTailscale("echo 'Tailscale is stopped.' >&2; exit 1", (env) =>
      expect(tailscaleIPv4(env)).toBeUndefined(),
    );
    withTailscale("echo 0.0.0.0", (env) => expect(tailscaleIPv4(env)).toBeUndefined());
    withTailscale("echo 192.168.1.5", (env) => expect(tailscaleIPv4(env)).toBeUndefined());
  });
});

describe("a run's folder", () => {
  it("lives in ~/.orchestrator unless OR_RUNNER_DIR names another", () => {
    expect(runnerDirFor("/Users/sample", {})).toBe("/Users/sample/.orchestrator");
    expect(runnerDirFor("/home/sample", { OR_RUNNER_DIR: "/tmp/runs " })).toBe("/tmp/runs");
  });

  it("holds the run's sockets, config, state, and workerd's process ID", () => {
    expect(runFolder("/Users/sample/.orchestrator", "todo-app-td-05-1a2b3c4d")).toEqual({
      dir: "/Users/sample/.orchestrator/todo-app-td-05-1a2b3c4d",
      api: "/Users/sample/.orchestrator/todo-app-td-05-1a2b3c4d/api.sock",
      viewer: "/Users/sample/.orchestrator/todo-app-td-05-1a2b3c4d/viewer.sock",
      config: "/Users/sample/.orchestrator/todo-app-td-05-1a2b3c4d/config.capnp",
      durableObjects: "/Users/sample/.orchestrator/todo-app-td-05-1a2b3c4d/do",
      workflows: "/Users/sample/.orchestrator/todo-app-td-05-1a2b3c4d/workflows",
      pid: "/Users/sample/.orchestrator/todo-app-td-05-1a2b3c4d/workerd.pid",
      log: "/Users/sample/.orchestrator/todo-app-td-05-1a2b3c4d/workerd.log",
      failure: "/Users/sample/.orchestrator/todo-app-td-05-1a2b3c4d/start-failure",
      release: "/Users/sample/.orchestrator/todo-app-td-05-1a2b3c4d/release",
      pack: "/Users/sample/.orchestrator/todo-app-td-05-1a2b3c4d/base.pack",
      base: "/Users/sample/.orchestrator/todo-app-td-05-1a2b3c4d/base",
      project: "/Users/sample/.orchestrator/todo-app-td-05-1a2b3c4d/project",
      dev: "/Users/sample/.orchestrator/todo-app-td-05-1a2b3c4d/dev.json",
    });
    expect(previewLinkFile("/Users/sample/.orchestrator")).toBe(
      "/Users/sample/.orchestrator/preview.url",
    );
  });

  it("fits the longest run ID's sockets under a short home folder", () => {
    const longest = `a${"-".repeat(62)}`;
    // At the limit exactly: a home folder longer than /Users/sample needs a shorter OR_RUNNER_DIR
    // for a run ID this long; real ones are far shorter.
    expect(runFolder("/Users/sample/.orchestrator", longest).viewer).toHaveLength(103);
    expect(103).toBeLessThanOrEqual(maxSocketPath);
  });

  it("refuses a socket path the system cannot bind, and a run ID that is not one", () => {
    expect(() => runFolder(`/${"x".repeat(60)}`, `a${"b".repeat(40)}`)).toThrow(
      /is longer than 103 bytes\. Set OR_RUNNER_DIR to a shorter folder\.$/,
    );
    expect(() => runFolder("/runs", "../etc")).toThrow("Not a run ID: ../etc");
  });
});
