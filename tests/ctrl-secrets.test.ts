import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { allProjectSecrets, projectSecrets } from "../src/secrets.ts";
import { calls, fakeHerdr, fakeTool } from "./fakes.ts";
import { host } from "../src/commands/host.ts";
import { secrets } from "../src/commands/secrets.ts";
import { runCtrl } from "./fixtures/in-process.ts";

// Real sops and age with a throwaway key, like the set-secret.sh tests.
describe("ctrl secrets", { timeout: 30_000 }, () => {
  let root: string;
  let bin: string;
  let env: NodeJS.ProcessEnv;

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "ctrl-secrets-")));
    bin = join(root, "bin");
    mkdirSync(bin);
    const key = join(root, "keys.txt");
    const keygen = spawnSync("age-keygen", ["-o", key], { encoding: "utf8" });
    const recipient = /Public key: (age1\w+)/.exec(keygen.stderr)![1];
    writeFileSync(
      join(root, ".sops.yaml"),
      `creation_rules:\n  - path_regex: secrets\\.enc\\.env$\n    age: ${recipient}\n`,
    );
    env = {
      PATH: `${bin}:${process.env.PATH}`,
      HOME: process.env.HOME,
      SOPS_AGE_KEY_FILE: key,
      OR_RUNNER_DIR: root,
      OR_PROJECT_ROOTS: join(root, "projects"),
    };
    // One known project, todo-app.
    mkdirSync(join(root, "projects/todo-app/.beads"), { recursive: true });
    writeFileSync(join(root, "projects/todo-app/.beads/metadata.json"), "{}");
  });

  afterEach(() => rmSync(root, { recursive: true, force: true }));

  const ctrl = (args: string[], input?: string) =>
    runCtrl({ secrets, host }, args, { cwd: tmpdir(), env, input });

  // ctrl's PATH has sops, in the dev shell and in a runtime; a run's sandbox has none.
  const hasSops = spawnSync("sops", ["--version"]).status === 0;

  it.skipIf(!hasSops)(
    "stores secrets on this machine with sops, and lists their names only",
    async () => {
      const first = await ctrl(["secrets", "set", "GITHUB_TOKEN"], "ghp_sample");
      expect(first.status, first.stderr).toBe(0);
      expect(first.stdout).toBe("Stored GITHUB_TOKEN in secrets.enc.env.\n");
      expect((await ctrl(["secrets", "set", "CLAUDE_CODE_OAUTH_TOKEN"], "sk-sample")).status).toBe(
        0,
      );
      const list = await ctrl(["secrets", "list"]);
      expect(list.status, list.stderr).toBe(0);
      expect(JSON.parse(list.stdout)).toEqual({
        secrets: ["GITHUB_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN"],
      });
      expect(list.stdout).not.toContain("sample");
    },
  );

  it("rejects a bad name", async () => {
    const result = await ctrl(["secrets", "set", "github-token"], "x");
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("The secret name must look like API_TOKEN.");
  });

  it("runs the command with the ctrl of a runtime on a Herdr machine, or under Nix without one", async () => {
    fakeHerdr(bin);
    // Answers the home-folder lookup like a remote host; records the rest.
    fakeTool(bin, "ssh", '[[ "$*" == *HOME* ]] && printf /home/sample; cat > /dev/null');
    const result = await ctrl(
      ["secrets", "set", "GITHUB_TOKEN", "--host", "remote-host"],
      "ghp_sample",
    );
    expect(result.status, result.stderr).toBe(0);
    const call = calls(bin).join("\n");
    // The newest run's runtime has a ctrl; before any run, the script runs under Nix's sops and
    // node.
    expect(call).toContain('if [ -x "$d/runtime/bin/ctrl" ]; then ctrl="$d/runtime/bin/ctrl"');
    expect(call).toContain(`exec "$ctrl" "$@"' sh 'secrets' 'set' 'GITHUB_TOKEN'`);
    expect(call).toContain("nix shell nixpkgs#sops nixpkgs#nodejs --command bash -c");
    expect(call).toContain("set-secret '\\''GITHUB_TOKEN'\\''");
    // The key path default of the dev shell, which sops does not use on macOS.
    expect(call).toContain(
      'SOPS_AGE_KEY_FILE="${SOPS_AGE_KEY_FILE:-$HOME/.config/sops/age/keys.txt}"',
    );
  });

  it.skipIf(!hasSops)(
    "stores a project's development keys apart from the runner's secrets",
    async () => {
      expect((await ctrl(["secrets", "set", "GITHUB_TOKEN"], "ghp_sample")).status).toBe(0);
      const set = await ctrl(["secrets", "set", "FOO", "--project", "todo-app"], "dev-value");
      expect(set.status, set.stderr).toBe(0);
      expect(set.stdout).toBe("Stored FOO in todo-app.enc.env.\n");
      const file = join(root, "project-secrets/todo-app.enc.env");
      expect(readFileSync(file, "utf8")).not.toContain("dev-value");
      expect(JSON.parse((await ctrl(["secrets", "list", "--project", "todo-app"])).stdout)).toEqual(
        {
          secrets: ["FOO"],
        },
      );
      expect(JSON.parse((await ctrl(["secrets", "list"])).stdout)).toEqual({
        secrets: ["GITHUB_TOKEN"],
      });
      // What the runner gets for the project's runs, and what redaction knows.
      expect(projectSecrets("todo-app", env)).toEqual({ FOO: "dev-value" });
      expect(allProjectSecrets(env)).toEqual([["FOO", "dev-value"]]);
    },
  );

  it.skipIf(!hasSops)("lists no keys for a project that has none", async () => {
    const list = await ctrl(["secrets", "list", "--project", "todo-app"]);
    expect(list.status, list.stderr).toBe(0);
    expect(JSON.parse(list.stdout)).toEqual({ secrets: [] });
    expect(projectSecrets("todo-app", env)).toEqual({});
  });

  it("refuses an unknown project with the known ones", async () => {
    const result = await ctrl(["secrets", "set", "FOO", "--project", "nope"], "x");
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("Unknown project nope. Known projects: todo-app");
  });

  it("refuses a project key named like the runner's own", async () => {
    for (const name of ["GITHUB_TOKEN", "OR_AGENT_LOGIN", "NX_BASE"]) {
      const result = await ctrl(["secrets", "set", name, "--project", "todo-app"], "x");
      expect(result.status).toBe(1);
      expect(result.stderr).toContain(`${name} is the runner's own`);
    }
  });

  it("checks the project here and stores its key on the host through ctrl host secrets", async () => {
    fakeHerdr(bin);
    fakeTool(bin, "ssh", '[[ "$*" == *HOME* ]] && printf /home/sample; cat > /dev/null');
    const result = await ctrl(
      ["secrets", "set", "FOO", "--project", "todo-app", "--host", "remote-host"],
      "dev",
    );
    expect(result.status, result.stderr).toBe(0);
    const call = calls(bin).join("\n");
    expect(call).toContain(`sh 'host' 'secrets' 'set' 'FOO' '--project' 'todo-app'`);
    // Without a runtime there, the script stores it in the project's file.
    expect(call).toContain("set-secret '\\''FOO'\\'' '\\''todo-app'\\''");
    const list = await ctrl(["secrets", "list", "--project", "todo-app", "--host", "remote-host"]);
    expect(list.status, list.stderr).toBe(0);
    expect(calls(bin).join("\n")).toContain(`${root}/project-secrets/todo-app.enc.env`);
    expect(
      (await ctrl(["secrets", "list", "--project", "nope", "--host", "remote-host"])).status,
    ).toBe(1);
  });
});
