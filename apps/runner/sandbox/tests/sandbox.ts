// Runs or-sandbox as the Run object does, on this machine, against a temporary /workspace.
import { execFileSync, spawn, spawnSync, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const main = fileURLToPath(new URL("../src/main.ts", import.meta.url));
const ehAgent = fileURLToPath(new URL("../or-agent", import.meta.url));

export const gitEnv = {
  ...process.env,
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "Someone",
  GIT_AUTHOR_EMAIL: "someone@example.test",
  GIT_COMMITTER_NAME: "Someone",
  GIT_COMMITTER_EMAIL: "someone@example.test",
};

export const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, env: gitEnv, encoding: "utf8" }).trim();

export const sandbox = () => {
  const root = mkdtempSync(join(tmpdir(), "or-sandbox-"));
  const ws = join(root, "workspace");
  const children: ChildProcess[] = [];
  const bin = join(root, "bin");
  mkdirSync(bin);
  symlinkSync(ehAgent, join(bin, "or-agent"));
  // The sandbox's own environment: no author of its own, so the checkout's config applies.
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PATH: `${bin}:${process.env.PATH}`,
    HOME: root,
    GIT_CONFIG_NOSYSTEM: "1",
    OR_WORKSPACE: ws,
  };
  return {
    root,
    ws,
    env,
    repo: join(ws, "repo"),
    // Runs a verb: its JSON result, or its failure.
    // "GitHub": a bare repository holding the base on staging. The sandbox never reaches it; the
    // tests take packs from it, as the Run object fetches them.
    github: join(root, "github.git"),
    // A pack of `commit`'s objects since `base` in "GitHub", as the Run object hands over.
    packFrom: (base: string, commit: string) =>
      execFileSync(
        "sh",
        ["-c", `git rev-list --objects ${commit} ^${base} | git pack-objects -q --stdout`],
        { cwd: join(root, "github.git") },
      ),
    run: (args: string[], input?: string | Buffer, extra: NodeJS.ProcessEnv = {}) => {
      const result = spawnSync(process.execPath, [main, ...args], {
        env: { ...env, ...extra },
        input,
        encoding: "utf8",
      });
      return {
        status: result.status,
        result: result.status === 0 ? JSON.parse(result.stdout) : undefined,
        error: result.stderr.trim(),
      };
    },
    // Runs a verb that prints bytes, not JSON.
    runRaw: (args: string[]) => {
      const result = spawnSync(process.execPath, [main, ...args], { env });
      return {
        status: result.status,
        stdout: result.stdout,
        error: result.stderr.toString().trim(),
      };
    },
    // Starts a verb that waits, such as watch, ticking every 20 ms; resolves as `run` returns.
    start: (args: string[]) => {
      const child = spawn(process.execPath, [main, ...args], {
        env: { ...env, OR_WATCH_TICK_MS: "20" },
        stdio: ["ignore", "pipe", "pipe"],
      });
      children.push(child);
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (chunk) => (stdout += chunk));
      child.stderr.on("data", (chunk) => (stderr += chunk));
      return new Promise<{ status: number | null; result: unknown; error: string }>((resolve) =>
        child.on("close", (status) =>
          resolve({
            status,
            result: status === 0 ? JSON.parse(stdout) : undefined,
            error: stderr.trim(),
          }),
        ),
      );
    },
    // A project with one commit on main, as the base pack ctrl dispatch sends.
    project: (files: Record<string, string> = { "README.md": "# Todo\n" }) => {
      const source = join(root, "source");
      git(root, "init", "-q", "-b", "main", source);
      for (const [path, content] of Object.entries(files))
        writeFileSync(join(source, path), content);
      git(source, "add", "-A");
      git(source, "commit", "-q", "-m", "base");
      const base = git(source, "rev-parse", "HEAD");
      // GitHub holds the base on staging, as it does for a real run.
      git(root, "init", "-q", "--bare", "-b", "main", join(root, "github.git"));
      git(source, "push", "-q", join(root, "github.git"), "HEAD:refs/heads/staging");
      const pack = execFileSync(
        "sh",
        ["-c", "git rev-list --objects --no-walk HEAD | git pack-objects -q --stdout"],
        { cwd: source },
      );
      return { base, pack };
    },
    cleanup: () => {
      for (const child of children) child.kill();
      // Git may still be writing in the background, such as an automatic gc.
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    },
  };
};
