import { spawnSync } from "node:child_process";

export type Workspace = { id: string; label: string };
export type Tab = { id: string; paneId: string };

// Operations the orchestrator needs from a terminal multiplexer. Herdr implements it first;
// a Rex adapter can implement the same interface and reuse the same tests.
export type Mux = {
  readonly name: string;
  version: () => string;
  workspaces: () => Workspace[];
  // Creates a workspace whose first tab gets `tab` as its label.
  openWorkspace: (options: { label: string; cwd: string; tab: string }) => {
    id: string;
    tab: Tab;
  };
  openTab: (options: { workspace: string; label: string; cwd: string }) => Tab;
  // Types the command into the pane's shell and presses Enter.
  run: (paneId: string, command: string) => void;
  read: (paneId: string, lines?: number) => string;
  // Pastes text into the pane as one bracketed paste, the way a terminal pastes it: a program
  // in the pane takes it as typed input, newlines included, without submitting it.
  paste: (paneId: string, text: string) => void;
  // Presses a key in the pane, such as Enter.
  press: (paneId: string, key: string) => void;
  closeWorkspace: (id: string) => void;
};

// `machine` sends every command to a saved Herdr machine over SSH (herdr --machine).
// `exec` starts the herdr process in place of this package's own, as ctrl does so that every
// subprocess it starts goes through one helper. It returns the command's output and throws an
// error for a failure, a timeout, or a buffer overflow.
export type HerdrExec = (
  command: string,
  args: string[],
  options: { env: NodeJS.ProcessEnv; timeout: number; what: string },
) => { stdout: string };
export type HerdrOptions = {
  command?: string;
  env?: NodeJS.ProcessEnv;
  machine?: string;
  exec?: HerdrExec;
};

type Json = Record<string, unknown>;

export const createHerdr = ({
  command = "herdr",
  env = process.env,
  machine,
  exec,
}: HerdrOptions = {}): Mux => {
  const target = machine ? ["--machine", machine] : [];
  const run = (args: string[], timeout = 30_000) => {
    const all = [...target, ...args];
    if (exec) {
      return exec(command, all, {
        env,
        timeout,
        what: `${command} ${all.join(" ")}`,
      }).stdout.trim();
    }
    const result = spawnSync(command, all, { env, encoding: "utf8", timeout });
    if (result.error) {
      const error = result.error as NodeJS.ErrnoException;
      if (error.code === "ENOENT")
        throw new Error(`Could not find ${command} on PATH. Run nix develop.`);
      // A timeout or buffer limit still leaves what the command printed.
      throw Object.assign(error, { output: `${result.stdout ?? ""}\n${result.stderr ?? ""}` });
    }
    if (result.status !== 0) {
      const detail =
        result.stderr.trim() || result.stdout.trim() || `exit ${result.status ?? result.signal}`;
      // The output stays on the error, for whoever records the failure.
      throw Object.assign(new Error(`${command} ${all.join(" ")} failed: ${detail}`), {
        output: `${result.stdout}\n${result.stderr}`,
      });
    }
    return result.stdout.trim();
  };
  const call = (args: string[]): Json => {
    const output = run(args);
    try {
      return (JSON.parse(output) as { result: Json }).result;
    } catch {
      throw new Error(`Unexpected ${command} ${args.join(" ")} output: ${JSON.stringify(output)}`);
    }
  };
  const field = (value: Json, path: string[]): string => {
    let current: unknown = value;
    for (const key of path) current = (current as Json | undefined)?.[key];
    if (typeof current !== "string") {
      throw new Error(`Herdr response has no ${path.join(".")}: ${JSON.stringify(value)}`);
    }
    return current;
  };
  const tab = (result: Json): Tab => ({
    id: field(result, ["tab", "tab_id"]),
    paneId: field(result, ["root_pane", "pane_id"]),
  });

  return {
    name: "herdr",
    version: () => {
      const output = run(["--version"]);
      const match = /^herdr (\S+)$/.exec(output);
      if (!match) throw new Error(`Unexpected herdr --version output: ${JSON.stringify(output)}`);
      return match[1];
    },
    workspaces: () => {
      const list = call(["workspace", "list"]).workspaces as Json[] | undefined;
      return (list ?? []).map((workspace) => ({
        id: field(workspace, ["workspace_id"]),
        label: typeof workspace.label === "string" ? workspace.label : "",
      }));
    },
    openWorkspace: ({ label, cwd, tab: tabLabel }) => {
      const result = call(["workspace", "create", "--cwd", cwd, "--label", label, "--no-focus"]);
      const first = tab(result);
      run(["tab", "rename", first.id, tabLabel]);
      return { id: field(result, ["workspace", "workspace_id"]), tab: first };
    },
    openTab: ({ workspace, label, cwd }) =>
      tab(
        call([
          "tab",
          "create",
          "--workspace",
          workspace,
          "--cwd",
          cwd,
          "--label",
          label,
          "--no-focus",
        ]),
      ),
    run: (paneId, line) => {
      run(["pane", "run", paneId, line]);
    },
    read: (paneId, lines = 80) =>
      run(["pane", "read", paneId, "--source", "recent", "--lines", String(lines)]),
    paste: (paneId, text) => {
      run(["pane", "send-text", paneId, `\x1b[200~${text}\x1b[201~`]);
    },
    press: (paneId, key) => {
      run(["pane", "send-keys", paneId, key]);
    },
    closeWorkspace: (id) => {
      run(["workspace", "close", id]);
    },
  };
};
