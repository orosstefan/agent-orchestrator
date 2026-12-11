import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  checkHost,
  describeFailures,
  failures,
  herdrVersionsMatch,
  parseServerStatus,
} from "../src/host-check.ts";
import type { RunHost } from "../src/host.ts";

const herdrCalls: string[][] = [];

type Answer = { status?: number; stdout?: string; stderr?: string };

// A host whose shell answers by the command it is asked to run, ready unless `answers` says not.
const fakeHost = (
  answers: Record<string, Answer> = {},
  docker = true,
  remote = true,
  server: Answer = { stdout: JSON.stringify({ running: true, version: "0.5.2" }) },
) => {
  const defaults: Record<string, Answer> = {
    "command -v nix": {},
    // Names of the secrets that are missing or empty: none.
    "decrypt --input-type": {},
    "df -Pk": { stdout: `${30 * 1024 * 1024}\n` },
    true: {},
  };
  const all = { ...defaults, ...answers };
  return {
    name: "remote-host",
    ssh: remote ? "remote-host" : undefined,
    runnerDir: "/home/me/.orchestrator",
    herdr: remote ? "remote-host" : undefined,
    herdrCli: (args: string[]) => {
      herdrCalls.push(args);
      return {
        status: server.status ?? 0,
        stdout: server.stdout ?? "",
        stderr: server.stderr ?? "",
      };
    },
    dockerUp: async () => docker,
    shell: (script: string) => {
      const key = Object.keys(all)
        .sort((a, b) => b.length - a.length)
        .find((candidate) => script.includes(candidate));
      const answer = all[key ?? ""] ?? {};
      return {
        status: answer.status ?? 0,
        stdout: answer.stdout ?? "",
        stderr: answer.stderr ?? "",
      };
    },
  } as unknown as RunHost;
};

const check = async (host: RunHost, mac: string | undefined = "0.5.1") =>
  checkHost(host, mac, { OR_MIN_FREE_GB: "20" });

describe("ctrl host check", () => {
  it("passes a ready host", async () => {
    const checks = await check(fakeHost());
    expect(failures(checks)).toEqual([]);
    expect(checks.map((entry) => entry.name)).toEqual([
      "ssh",
      "nix",
      "docker",
      "herdr",
      "secrets",
      "disk",
    ]);
  });

  it("skips the SSH check for this machine", async () => {
    const checks = await check(fakeHost({}, true, false));
    expect(checks.map((entry) => entry.name)).not.toContain("ssh");
  });

  it("fails when SSH needs a prompt, and checks nothing else", async () => {
    const checks = await check(
      fakeHost({
        true: { status: 255, stderr: "Permission denied (publickey)" },
      }),
    );
    expect(checks).toHaveLength(1);
    expect(describeFailures(checks)[0]).toContain("Permission denied");
  });

  it("fails without Nix", async () => {
    const checks = await check(fakeHost({ "command -v nix": { status: 1 } }));
    expect(describeFailures(checks)).toHaveLength(1);
    expect(describeFailures(checks)[0]).toContain("non-interactive SSH session on remote-host");
    expect(describeFailures(checks)[0]).toContain("command -v nix");
  });

  it("fails when Docker does not answer", async () => {
    const checks = await check(fakeHost({}, false));
    expect(describeFailures(checks)).toEqual([
      "- Docker isn't running on remote-host. Start it, then dispatch again.",
    ]);
  });

  it("fails without a Herdr server, asking through the saved machine's session", async () => {
    herdrCalls.length = 0;
    const checks = await check(fakeHost({}, true, true, { status: 1, stderr: "no server" }));
    expect(describeFailures(checks)[0]).toContain(
      "No Herdr server answers on remote-host: no server",
    );
    expect(herdrCalls).toEqual([["status", "server", "--json"]]);
  });

  it("tells a stopped server to be started, and reports a missing herdr as a failure", async () => {
    const stopped = await check(
      fakeHost({}, true, true, { stdout: JSON.stringify({ running: false, version: null }) }),
    );
    expect(describeFailures(stopped)[0]).toContain(
      "server on remote-host is not running. Start it",
    );
    const missing = fakeHost({}, false);
    missing.herdrCli = () => {
      throw new Error("Could not find herdr on PATH.");
    };
    const checks = await check(missing);
    expect(checks.map((entry) => entry.name)).toContain("secrets");
    expect(failures(checks).map((entry) => entry.name)).toEqual(["docker", "herdr"]);
    expect(describeFailures(checks)[1]).toContain("Could not find herdr on PATH");
  });

  it("compares the running servers' versions", async () => {
    const running = (version: string) => ({ stdout: JSON.stringify({ running: true, version }) });
    expect(herdrVersionsMatch("0.5.2", "0.5.9")).toBe(true);
    expect(failures(await check(fakeHost({}, true, true, running("0.5.2")), "0.5.9"))).toEqual([]);
    const checks = await check(fakeHost({}, true, true, running("0.8.3")), "0.9.1");
    expect(describeFailures(checks)[0]).toContain("server on remote-host runs 0.8.3");
    expect(failures(await check(fakeHost({}, true, true, running("0.5.2")), "1.5.2"))).toHaveLength(
      1,
    );
    expect(describeFailures(await check(fakeHost({}, true, true, { stdout: "{}" })))[0]).toContain(
      "could not be read",
    );
    expect(parseServerStatus('{"version":"0.9.5"}')).toEqual({
      state: "running",
      version: "0.9.5",
    });
    // No Mac server: the check fails rather than comparing with an installed binary.
    expect(describeFailures(await checkHost(fakeHost(), undefined, {}))[0]).toContain(
      "this machine",
    );
  });

  it("fails when the secrets do not decrypt", async () => {
    const checks = await check(
      fakeHost({ "decrypt --input-type": { status: 3, stderr: "no age key" } }),
    );
    expect(describeFailures(checks)[0]).toContain("does not decrypt");
    // Ciphertext for a lost key cannot be extended: the key comes back or the file is replaced.
    expect(describeFailures(checks)[0]).toContain("Restore the age key");
    expect(describeFailures(checks)[0]).toContain("move the file aside");
    const absent = await check(
      fakeHost({ "decrypt --input-type": { status: 2, stderr: "does not exist" } }),
    );
    expect(describeFailures(absent)[0]).not.toContain("move the file aside");
  });

  it("never forwards SOPS's error text, which can quote a plaintext secret", async () => {
    const checks = await check(
      fakeHost({
        "decrypt --input-type": {
          status: 1,
          stderr: "line 1: could not parse GITHUB_TOKEN ghp_fake_secret",
        },
      }),
    );
    expect(JSON.stringify(checks)).not.toContain("ghp_fake_secret");
    expect(describeFailures(checks)[0]).toContain("does not decrypt");
    expect(describeFailures(checks)[0]).toContain("ctrl secrets set");
  });

  it("fails when a secret is missing or empty, naming it without reading any value", async () => {
    const checks = await check(
      fakeHost({
        "decrypt --input-type": { stdout: "CLAUDE_CODE_OAUTH_TOKEN\nCODEX_AUTH_JSON\n" },
      }),
    );
    expect(describeFailures(checks)[0]).toContain(
      "lacks a value for CLAUDE_CODE_OAUTH_TOKEN, CODEX_AUTH_JSON",
    );
    // The fix works on a host that has no runtime yet.
    expect(describeFailures(checks)[0]).not.toContain("clone");
    expect(describeFailures(checks)[0]).toContain("before remote-host has a run's runtime");
    let script = "";
    const host = fakeHost();
    const shell = host.shell;
    host.shell = (text: string) => ((script += text), shell(text));
    await check(host);
    expect(script).toContain("--extract");
    expect(script).not.toMatch(/decrypt [^;]*--output-type json/);
  });

  it("fails below 20 GB free", async () => {
    const checks = await check(fakeHost({ "df -Pk": { stdout: `${5 * 1024 * 1024}\n` } }));
    expect(describeFailures(checks)[0]).toContain("Only 5.0 GB are free");
  });

  it("lists every failure at once", async () => {
    const checks = await check(
      fakeHost({ "command -v nix": { status: 1 }, "df -Pk": { stdout: "1\n" } }, false),
    );
    expect(failures(checks).map((entry) => entry.name)).toEqual(["nix", "docker", "disk"]);
  });
});

describe("the secrets probe", () => {
  it("asks sops for each secret by its quoted key, run by a real shell", async () => {
    const dir = mkdtempSync(join(tmpdir(), "probe-"));
    try {
      mkdirSync(join(dir, "bin"));
      writeFileSync(join(dir, "secrets.enc.env"), "encrypted\n");
      // sops answers a value only for a key path like ["NAME"], as the real one does.
      writeFileSync(
        join(dir, "bin/sops"),
        `#!/bin/sh
[ "$2" = --extract ] || exit 0
case "$3" in '["'*'"]') echo value;; *) echo "bad path $3" >&2; exit 1;; esac
`,
      );
      chmodSync(join(dir, "bin/sops"), 0o755);
      const host = {
        ...fakeHost(),
        runnerDir: dir,
        shell: (script: string) => {
          if (!script.includes("secrets.enc.env")) return fakeHost().shell(script);
          const result = spawnSync("sh", ["-c", script], {
            encoding: "utf8",
            env: { ...process.env, PATH: `${join(dir, "bin")}:/usr/bin:/bin` },
          });
          return { status: result.status ?? 1, stdout: result.stdout, stderr: result.stderr };
        },
      } as unknown as RunHost;
      const checks = await check(host);
      expect(checks.find((entry) => entry.name === "secrets")).toEqual({
        name: "secrets",
        ok: true,
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
