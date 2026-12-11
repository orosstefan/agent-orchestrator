import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { RunView } from "@orchestrator/run-protocol";
import { followLog, openShell, runAgent, type SandboxTabOptions } from "../src/sandbox-tabs.ts";
import { calls, fakeTool } from "./fakes.ts";

const intervals = { poll: 5, handOver: 10, paste: 1, giveUp: 1000 };
// The other test files start many processes at once, so the tab can take a while to get there.
const wait = { timeout: 30_000 };

describe("the sandbox tabs", { timeout: 120_000 }, () => {
  let bin: string;
  let output: string;
  let container: string | undefined;
  let tab: SandboxTabOptions;

  beforeEach(() => {
    bin = mkdtempSync(join(tmpdir(), "sandbox-tabs-"));
    output = "";
    container = "workerd-x";
    // Docker runs the container once the runner names it; or-agent keeps its state in files.
    fakeTool(
      bin,
      "docker",
      `state="${bin}"
[ "$1" = ps ] && { [ -e "$state/running" ] && echo 1a2b3c; exit 0; }
[ "$1" = exec ] || exit 0
case "$*" in
  *"or-agent next builder") cat "$state/next" 2>/dev/null ;;
  *"or-agent live builder") [ -e "$state/live" ] ;;
  *"or-agent begin builder "*) rm -f "$state/next" ;;
  *"or-agent end builder") rm -f "$state/live" ;;
  *"or-agent run builder "*)
    turn="\${@: -1}"
    touch "$state/live"
    [ "$turn" = t1 ] && echo "t2 continue" > "$state/next" || rm -f "$state/next"
    while [ -e "$state/live" ]; do sleep 0.02; done ;;
  *"test -e /workspace/resolving") [ -e "$state/resolving" ] ;;
  *"or-agent resume builder")
    touch "$state/resumed"
    while [ -e "$state/resumed" ]; do sleep 0.02; done ;;
  *"or-agent prompt t2") printf 'Make the badge blue.\\nKeep the size.' ;;
esac`,
    );
    writeFileSync(join(bin, "running"), "");
    tab = {
      runId: "r1",
      client: {
        view: async () => {
          if (!container) throw new Error("connection refused");
          return { container } as RunView;
        },
      },
      env: { PATH: `${bin}:${process.env.PATH}` },
      write: (text) => (output += text),
      intervals,
    };
  });
  afterEach(() => rmSync(bin, { recursive: true, force: true }));

  const docker = () => calls(bin).filter((line) => line.startsWith("docker exec"));

  it("follows a log inside the run's container, once the sandbox runs", async () => {
    container = undefined;
    rmSync(join(bin, "running"));
    const following = followLog(tab, "checks");
    await expect.poll(() => output, wait).toBe("Waiting for the sandbox of r1…\n");
    container = "workerd-x";
    writeFileSync(join(bin, "running"), "");
    expect(await following).toBe(0);
    expect(docker()).toEqual(["docker exec workerd-x tail -n +1 -F /workspace/logs/checks.log"]);
  });

  it("opens a shell in the run's checkout as the agents' user", async () => {
    expect(await openShell(tab)).toBe(0);
    expect(docker()).toEqual(["docker exec -it -u node -w /workspace/repo workerd-x bash"]);
  });

  it("gives up on a sandbox that never runs", async () => {
    rmSync(join(bin, "running"));
    await expect(
      followLog({ ...tab, intervals: { ...intervals, giveUp: 20 } }, "dev"),
    ).rejects.toThrow("No sandbox for r1 after 0 minutes.");
  });

  it("starts the agent's session, pastes later turns into it, and starts a new one when asked", async () => {
    const typed: string[] = [];
    const mux = {
      paste: (pane: string, text: string) => typed.push(`${pane} paste ${text}`),
      press: (pane: string, key: string) => typed.push(`${pane} press ${key}`),
    };
    const stop = new AbortController();
    writeFileSync(join(bin, "next"), "t1 new\n");
    const running = runAgent({
      ...tab,
      role: "builder",
      mux,
      paneId: "w9:p2",
      signal: stop.signal,
    });
    // The first turn starts the CLI; the second goes to the same session.
    await expect
      .poll(() => typed, wait)
      .toEqual(["w9:p2 paste Make the badge blue.\nKeep the size.", "w9:p2 press Enter"]);
    expect(output).toBe("The builder of r1: waiting for its first turn.\n");
    // The third needs a new session: the tab ends this one and starts another.
    writeFileSync(join(bin, "next"), "t3 new\n");
    await expect.poll(() => output, wait).toContain("── t1 ended · waiting for the next turn ──\n");
    // Once the new session runs, end it, as closing the tab would.
    await expect
      .poll(
        () =>
          docker().some((line) => line.endsWith("or-agent run builder t3")) &&
          existsSync(join(bin, "live")),
        wait,
      )
      .toBe(true);
    stop.abort();
    rmSync(join(bin, "live"), { force: true });
    expect(await running).toBe(0);
    expect(existsSync(join(bin, "next"))).toBe(false);
    const sessions = docker().filter((line) => line.includes("or-agent run"));
    expect(sessions).toEqual([
      "docker exec -i -u node -e TERM=xterm-256color workerd-x or-agent run builder t1",
      "docker exec -i -u node -e TERM=xterm-256color workerd-x or-agent run builder t3",
    ]);
    expect(docker()).toContain("docker exec -u node workerd-x or-agent begin builder t2");
    expect(docker()).toContain("docker exec -u node workerd-x or-agent end builder");
    expect(readFileSync(join(bin, "calls.log"), "utf8")).not.toContain("or-agent begin builder t3");
  });

  it("waits while a resolution holds the builder, then starts the CLI again in its session", async () => {
    const typed: string[] = [];
    const mux = {
      paste: (_pane: string, text: string) => typed.push(`paste ${text}`),
      press: (_pane: string, key: string) => typed.push(`press ${key}`),
    };
    const input = new PassThrough();
    const stop = new AbortController();
    writeFileSync(join(bin, "next"), "t1 new\n");
    writeFileSync(join(bin, "resolving"), "");
    const running = runAgent({
      ...tab,
      role: "builder",
      mux,
      paneId: "w9:p2",
      signal: stop.signal,
      input,
    });
    await expect.poll(() => existsSync(join(bin, "live")), wait).toBe(true);
    // The runner stopped the CLI for the resolution.
    rmSync(join(bin, "live"));
    await expect.poll(() => output, wait).toContain("held for a conflict resolution");
    expect(existsSync(join(bin, "resumed"))).toBe(false);
    // A request typed meanwhile is kept, and goes to the builder once it is back.
    input.write("Make the badge blue.\n");
    await expect.poll(() => output, wait).toContain("queued (1)");
    rmSync(join(bin, "resolving"));
    await expect.poll(() => existsSync(join(bin, "resumed")), wait).toBe(true);
    // (The fake CLI also queued a turn of the runner's own, pasted first.)
    await expect
      .poll(() => typed.slice(-2), wait)
      .toEqual(["paste Make the badge blue.", "press Enter"]);
    stop.abort();
    rmSync(join(bin, "resumed"), { force: true });
    expect(await running).toBe(0);
  });

  it("holds the resumed builder again for a second resolution, and keeps what is typed", async () => {
    const typed: string[] = [];
    const mux = {
      paste: (_pane: string, text: string) => typed.push(`paste ${text}`),
      press: (_pane: string, key: string) => typed.push(`press ${key}`),
    };
    const input = new PassThrough();
    const stop = new AbortController();
    writeFileSync(join(bin, "next"), "t1 new\n");
    writeFileSync(join(bin, "resolving"), "");
    const running = runAgent({
      ...tab,
      role: "builder",
      mux,
      paneId: "w9:p2",
      signal: stop.signal,
      input,
    });
    await expect.poll(() => existsSync(join(bin, "live")), wait).toBe(true);
    rmSync(join(bin, "live"));
    await expect.poll(() => output, wait).toContain("held for a conflict resolution");
    rmSync(join(bin, "resolving"));
    await expect.poll(() => existsSync(join(bin, "resumed")), wait).toBe(true);
    // The resumed CLI ends as the second resolution holds it.
    rmSync(join(bin, "resumed"));
    writeFileSync(join(bin, "resolving"), "");
    await expect.poll(() => output.split("held for a conflict resolution").length, wait).toBe(3);
    input.write("Make the badge green.\n");
    await expect.poll(() => output, wait).toContain("queued (1)");
    rmSync(join(bin, "resolving"));
    await expect.poll(() => existsSync(join(bin, "resumed")), wait).toBe(true);
    await expect
      .poll(() => typed.slice(-2), wait)
      .toEqual(["paste Make the badge green.", "press Enter"]);
    stop.abort();
    rmSync(join(bin, "resumed"), { force: true });
    expect(await running).toBe(0);
  });

  it("holds an idle builder, its CLI exited, and delivers what is typed once it is back", async () => {
    const typed: string[] = [];
    const mux = {
      paste: (_pane: string, text: string) => typed.push(`paste ${text}`),
      press: (_pane: string, key: string) => typed.push(`press ${key}`),
    };
    const input = new PassThrough();
    const stop = new AbortController();
    const running = runAgent({
      ...tab,
      role: "builder",
      mux,
      paneId: "w9:p2",
      signal: stop.signal,
      input,
    });
    // No turn, so the tab idles; then a resolution holds the builder.
    writeFileSync(join(bin, "resolving"), "");
    await expect.poll(() => output, wait).toContain("held for a conflict resolution");
    input.write("Rename the badge.\n");
    await expect.poll(() => output, wait).toContain("queued (1)");
    rmSync(join(bin, "resolving"));
    await expect.poll(() => existsSync(join(bin, "resumed")), wait).toBe(true);
    await expect
      .poll(() => typed.slice(-2), wait)
      .toEqual(["paste Rename the badge.", "press Enter"]);
    stop.abort();
    rmSync(join(bin, "resumed"), { force: true });
    expect(await running).toBe(0);
  });
});
