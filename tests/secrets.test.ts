import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const script = fileURLToPath(new URL("../scripts/set-secret.sh", import.meta.url));

// Uses the real sops and age from the Nix shell, with a throwaway key and .sops.yaml.
describe("scripts/set-secret.sh", () => {
  let root: string;
  let env: NodeJS.ProcessEnv;
  const file = () => join(root, "secrets.enc.env");

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "set-secret-")));
    const key = join(root, "keys.txt");
    const keygen = spawnSync("age-keygen", ["-o", key], { encoding: "utf8" });
    expect(keygen.status, keygen.stderr).toBe(0);
    const recipient = /Public key: (age1\w+)/.exec(keygen.stderr)![1];
    writeFileSync(
      join(root, ".sops.yaml"),
      `creation_rules:\n  - path_regex: secrets\\.enc\\.env$\n    age: ${recipient}\n`,
    );
    env = { PATH: process.env.PATH, SOPS_AGE_KEY_FILE: key, OR_RUNNER_DIR: root };
  });

  afterEach(() => rmSync(root, { recursive: true, force: true }));

  const set = (args: string[], input: string) =>
    spawnSync(script, args, { cwd: tmpdir(), env, input, encoding: "utf8" });
  const decrypt = () =>
    spawnSync("sops", ["decrypt", file()], { cwd: tmpdir(), env, encoding: "utf8" }).stdout;

  it("creates the file, stores values encrypted, and keeps it owner-only", () => {
    const token = "sk-test-claude-token";
    const first = set(["CLAUDE_CODE_OAUTH_TOKEN"], token);
    expect(first.status, first.stderr).toBe(0);
    expect(first.stdout).toBe("Stored CLAUDE_CODE_OAUTH_TOKEN in secrets.enc.env.\n");
    const auth = Buffer.from('{"tokens":{"refresh_token":"r"}}').toString("base64");
    expect(set(["CODEX_AUTH_JSON"], auth).status).toBe(0);

    expect(readFileSync(file(), "utf8")).not.toContain(token);
    expect(statSync(file()).mode & 0o777).toBe(0o600);
    expect(decrypt()).toBe(`CLAUDE_CODE_OAUTH_TOKEN=${token}\nCODEX_AUTH_JSON=${auth}\n`);
  });

  it("replaces an existing value", () => {
    set(["CLAUDE_CODE_OAUTH_TOKEN"], "old");
    set(["CLAUDE_CODE_OAUTH_TOKEN"], "new");
    expect(decrypt()).toBe("CLAUDE_CODE_OAUTH_TOKEN=new\n");
  });

  it("rejects a malformed name and an empty value without writing", () => {
    expect(set(["claude-token"], "x").status).toBe(2);
    expect(set(["CLAUDE_CODE_OAUTH_TOKEN"], "").stderr).toContain("The value is empty.");
    expect(() => statSync(file())).toThrow();
  });

  it("explains a missing sops before reading the value", () => {
    const result = spawnSync(script, ["GITHUB_TOKEN"], {
      cwd: tmpdir(),
      env: { ...env, PATH: "/usr/bin:/bin" },
      input: "value",
      encoding: "utf8",
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(
      "sops is not on PATH. Store the secret with: ctrl secrets set GITHUB_TOKEN",
    );
    expect(result.stderr).not.toContain("EPIPE");
  });
});
