// The run tab: `ctrl run follow` prints a run's steps as they happen, and when the run waits for
// a person, shows its prompt, checks the answer against it, and sends it. It never closes a run:
// once the PR merged it says to close it from the machine that holds the issues. At a UI preview it serves the run's viewer on a loopback port, inside this
// process, for as long as the tab runs. For a device-preview run it also serves the run's
// preview.sock on this host's Tailscale address, and on that address only.
import { existsSync, readFileSync } from "node:fs";
import { connect, createServer, type Server, type Socket } from "node:net";
import { createSecureContext, TLSSocket, type SecureContext } from "node:tls";
import { createInterface } from "node:readline";
import type { Readable } from "node:stream";
import {
  checkAnswer,
  isEnded,
  type Answer,
  type Prompt,
  type RunEvent,
  type RunView,
} from "@orchestrator/run-protocol";
import { recordFailure } from "./telemetry.ts";
import { openOnIphone, previewLink } from "./device.ts";
import { qrText } from "./qr.ts";
import {
  previewLinkFile,
  isOwnersDevice,
  previewPort,
  previewSocket,
  runFolder,
  startTailscale,
  tailscaleCertificate,
  tailscaleDnsName,
  tailscaleIPv4,
} from "./run-host.ts";

// A run's runner, as the tab reaches it. `view` throws when the runner does not answer.
export type RunClient = {
  view: (after: number) => Promise<RunView>;
  answer: (answer: Answer) => Promise<{ status: number; body: Record<string, unknown> }>;
};

export type FollowOptions = {
  runId: string;
  client: RunClient;
  input: Readable;
  write: (text: string) => void;
  // The host's runner folder, with the run's viewer socket and the gateway's link file.
  runnerDir: string;
  // Where telemetry goes; the process environment by default.
  env?: NodeJS.ProcessEnv;
  // This host's Tailscale IPv4 address, undefined when Tailscale is not running. `tailscale ip -4`
  // by default.
  tailscaleIp?: () => string | undefined;
  // This host's MagicDNS name, undefined when Tailscale names none. `tailscale status --json` by
  // default.
  tailscaleName?: () => string | undefined;
  // The certificate and key for the MagicDNS name, fetched each time the tab starts serving, and
  // kept in memory. `tailscale cert` by default; rejects when Tailscale cannot issue one.
  certificate?: (name: string) => Promise<{ cert: string; key: string }>;
  // Whether the device connecting from `address` is the person's own. The preview forwards only
  // their devices' connections, whatever else the tailnet's policy lets reach this host. By
  // default Tailscale's `whois` must name this host's owner.
  allowPeer?: (address: string | undefined) => Promise<boolean>;
  // Opens the recipe's link on the iPhone plugged into this Mac and answers with the line to
  // print. `xcrun devicectl` by default.
  openOnDevice?: (link: string) => Promise<string>;
  // How often the tab polls the run, waits for an unreachable runner, and rechecks a prompt.
  intervals?: { poll: number; down: number; recheck: number };
};

const time = (date = new Date()) => date.toTimeString().slice(0, 8);

const line = (event: RunEvent) =>
  `${event.at.slice(11, 19)}  ${event.status.slice(0, 18).padEnd(18)}  ${event.message}`;

// What a run tab says once the run's PR merged, and to the finish answer: closing is the job of
// the machine that holds the issues, never of a run tab.
export const closeFromMac = (view: { project: string; issue: string }, merged = true) =>
  merged
    ? `PR merged. Close ${view.issue} from the Mac: ctrl close ${view.project} ${view.issue}`
    : `Once the PR merged, close ${view.issue} from the Mac: ctrl close ${view.project} ${view.issue}`;

// The answers a prompt takes, as the tab asks for them: "retry <guidance> | abandon > ".
export const promptLine = (prompt: Prompt) =>
  `${prompt.answers
    .map((offer) =>
      offer.verb === "retry"
        ? offer.text === "required"
          ? "retry <guidance>"
          : "retry [guidance]"
        : offer.verb,
    )
    .join(" | ")} > `;

// Lines from the person, one at a time; null when none came within the wait, undefined once the
// input ended.
const lineReader = (input: Readable) => {
  const lines: string[] = [];
  let ended = false;
  let wake = () => {};
  const reader = createInterface({ input, terminal: false });
  reader.on("line", (text) => {
    lines.push(text);
    wake();
  });
  reader.on("close", () => {
    ended = true;
    wake();
  });
  return {
    async next(wait: number): Promise<string | null | undefined> {
      if (!lines.length && !ended) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, wait);
          wake = () => {
            clearTimeout(timer);
            resolve();
          };
        });
      }
      if (lines.length) return lines.shift()!;
      return ended ? undefined : null;
    },
    // Keys typed before a prompt, for an earlier one, do not answer it.
    drop: () => void (lines.length = 0),
    close: () => reader.close(),
  };
};

// Serves a run's socket on a TCP port: the viewer on a loopback port for the link on this
// machine, the device preview on the host's Tailscale address. Closing it also ends the
// connections it carries.
const bridge = (
  socket: string,
  host: string,
  port = 0,
  // Decides about each connection before any of its bytes reach the socket.
  allow?: (address: string | undefined) => Promise<boolean>,
  // Serves TLS with this context, whose key stays in memory.
  secureContext?: SecureContext,
) =>
  new Promise<Server>((resolve, reject) => {
    const open = new Set<Socket>();
    const server = createServer((client) => {
      if (allow) {
        client.pause();
        client.on("error", () => client.destroy());
        void allow(client.remoteAddress).then(
          (ok) => (ok ? forward(client) : client.destroy()),
          () => client.destroy(),
        );
        return;
      }
      forward(client);
    });
    const forward = (raw: Socket) => {
      if (raw.destroyed) return;
      const client: Socket = secureContext
        ? new TLSSocket(raw, { isServer: true, secureContext })
        : raw;
      if (client !== raw) raw.on("error", () => client.destroy());
      const origin = connect(socket);
      open.add(client);
      open.add(origin);
      client.pipe(origin).pipe(client);
      const close = () => {
        open.delete(client);
        open.delete(origin);
        client.destroy();
        origin.destroy();
      };
      client.on("error", close);
      origin.on("error", close);
      client.on("close", close);
      origin.on("close", close);
      client.resume();
    };
    const end = server.close.bind(server);
    server.close = (callback) => {
      for (const connection of open) connection.destroy();
      return end(callback);
    };
    server.once("error", reject);
    server.listen(port, host, () => resolve(server));
  });

export const followRun = async (options: FollowOptions): Promise<number> => {
  const { runId, client, write, runnerDir } = options;
  const intervals = options.intervals ?? {
    poll: 2000,
    down: 5000,
    recheck: 5000,
  };
  const input = lineReader(options.input);
  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  let viewerServer: Server | undefined;
  let previewServer: Server | undefined;
  let after = 0;
  let asked = -1;

  // The viewer links not shown yet that are available now: on this machine once the run's
  // viewer socket exists, and through the host's gateway once it advertises its link.
  const links = async (viewer: string, shown: Set<string>) => {
    const fresh: string[] = [];
    const socket = runFolder(runnerDir, runId).viewer;
    if (!shown.has("local") && existsSync(socket)) {
      viewerServer ??= await bridge(socket, "127.0.0.1").catch(() => undefined);
      const address = viewerServer?.address();
      if (address && typeof address === "object") {
        fresh.push(`  on this machine: http://127.0.0.1:${address.port}${viewer}\n`);
        shown.add("local");
      }
    }
    if (!shown.has("private")) {
      let origin = "";
      let mode = "";
      try {
        [origin = "", mode = ""] = readFileSync(previewLinkFile(runnerDir), "utf8").split("\n");
      } catch {}
      if (origin.startsWith("https://") && mode) {
        fresh.push(`  through ${mode}: ${origin}${viewer}\n`);
        shown.add("private");
      }
    }
    return fresh.join("");
  };

  const tailscaleName =
    options.tailscaleName ?? (() => tailscaleDnsName(options.env ?? process.env));
  // The device preview's address as the sandbox learns it (OR_PREVIEW_URL): this host's MagicDNS
  // name and the last port of the run's block.
  const previewUrl = () => {
    try {
      const base = Number(
        (
          JSON.parse(readFileSync(runFolder(runnerDir, runId).dev, "utf8")) as {
            DEV_PORT_BASE?: string;
          }
        ).DEV_PORT_BASE,
      );
      const name = tailscaleName();
      return name && Number.isInteger(base) ? `https://${name}:${previewPort(base)}` : undefined;
    } catch {
      return undefined;
    }
  };

  // What a device-preview stop prints instead of viewer links: the recipe's link as text and as a
  // QR code, and on a Mac with one iPhone on a cable, the link opened on it, once per stop.
  const devicePreview = async (recipeLink: string) => {
    const url = previewUrl();
    if (!url) {
      return "  The device preview has no address yet: Tailscale must be running on this host.\n";
    }
    const link = previewLink(recipeLink, url);
    let text = `  Open on the iPhone: ${link}\n`;
    try {
      text += `${qrText(link)
        .map((row) => `  ${row}`)
        .join("\n")}\n`;
    } catch {
      text += "  (The link is too long for a QR code.)\n";
    }
    text += "  Scan it with the iPhone's camera while Tailscale is on.\n";
    const opened = await (options.openOnDevice ?? openOnIphone)(link).catch(
      (error: Error) => `Could not open the link on an iPhone (${error.message}).`,
    );
    return `${text}  ${opened.replace(/\s+/g, " ").trim()}\n`;
  };

  // Asks for the answer to the open prompt: "finished" once finish was answered, "ended"
  // when the input ended, and "moved" when the run moved on.
  const ask = async (view: RunView, prompt: Prompt): Promise<"finished" | "ended" | "moved"> => {
    if (options.input === process.stdin && process.stdin.isTTY) input.drop();
    const shown = new Set<string>();
    if (prompt.kind === "preview" && view.preview) {
      write(
        "  Try the app on your iPhone; ask the builder tab for any changes, then approve here.\n",
      );
      write(await devicePreview(view.preview.link));
    } else if (prompt.kind === "preview") {
      write(
        "  You can click through the app until you answer; the next builder turn makes it view-only.\n",
      );
      write("  Ask the builder tab for any changes, then approve here once it is done.\n");
      if (view.viewer) write(await links(view.viewer, shown));
    }
    for (const offer of prompt.answers) {
      if (offer.verb === "accept" || offer.verb === "abandon") {
        write(`  ${offer.verb} ${offer.effect}.\n`);
      }
    }
    const question = promptLine(prompt);
    write(question);
    for (;;) {
      const text = await input.next(intervals.recheck);
      if (text === undefined) return "ended";
      if (text === null) {
        // Answered elsewhere (ctrl run answer, another tab): the run has a newer event.
        let moved = false;
        try {
          moved = (await client.view(prompt.gate)).events.length > 0;
        } catch {}
        if (moved) {
          write("\n  (answered elsewhere)\n");
          return "moved";
        }
        if (prompt.kind === "preview" && view.viewer) {
          const fresh = await links(view.viewer, shown);
          if (fresh) write(`\n${fresh}${question}`);
        }
        continue;
      }
      const [verb = "", ...rest] = text.trim().split(/\s+/);
      const answer = {
        gate: prompt.gate,
        verb,
        ...(rest.length ? { text: rest.join(" ") } : {}),
      } as Answer;
      const checked = checkAnswer(prompt, answer);
      if ("refusal" in checked) {
        write(`  ${checked.refusal}\n${question}`);
        continue;
      }
      if ("finish" in checked) {
        write(`  ${closeFromMac(view, view.status === "pr_merged")}\n`);
        return "finished";
      }
      const startMs = Date.now();
      let sent;
      try {
        sent = await client.answer(answer);
      } catch (error) {
        recordFailure(
          options.env ?? process.env,
          view.project,
          view.issue,
          "run follow",
          startMs,
          error,
          {
            "or.run.id": runId,
          },
        );
        throw error;
      }
      if (sent.status === 200) {
        write("  sent.\n");
        return "moved";
      }
      write(`  ${String(sent.body.error ?? `The runner answered ${sent.status}.`)}\n`);
      if (sent.status === 409) return "moved";
      write(question);
    }
  };

  // A device-preview run has preview.sock in its folder. Its port is the last of the run's
  // DEV_PORT_BASE block, on this host's Tailscale address only: never 0.0.0.0, loopback, or a LAN
  // address. Without Tailscale the tab says how to start it and keeps looking while the run goes on.
  const folder = runFolder(runnerDir, runId);
  const tailscaleIp = options.tailscaleIp ?? (() => tailscaleIPv4(options.env ?? process.env));
  const allowPeer =
    options.allowPeer ?? ((peer) => isOwnersDevice(options.env ?? process.env, peer));
  let announced = "";
  let serving = false;
  let stopped = false;
  const servePreview = async () => {
    if (previewServer || serving || !existsSync(previewSocket(folder))) return;
    let base: number;
    try {
      base = Number(
        (
          JSON.parse(readFileSync(folder.dev, "utf8")) as {
            DEV_PORT_BASE?: string;
          }
        ).DEV_PORT_BASE,
      );
    } catch {
      return;
    }
    if (!Number.isInteger(base)) return;
    const announce = (message: string) => {
      if (announced === message) return;
      announced = message;
      write(`${message}\n`);
    };
    const address = tailscaleIp();
    const name = address ? tailscaleName() : undefined;
    if (!address || !name) {
      announce(
        `  Tailscale is not running on this host, so the device preview is not served. Start it with: ${startTailscale}`,
      );
      return;
    }
    serving = true;
    try {
      const port = previewPort(base);
      const { cert, key } = await (
        options.certificate ?? ((host) => tailscaleCertificate(options.env ?? process.env, host))
      )(name);
      const server = await bridge(
        previewSocket(folder),
        address,
        port,
        allowPeer,
        createSecureContext({ cert, key }),
      );
      if (stopped) return void server.close();
      previewServer = server;
      announce(`  device preview served at https://${name}:${port}`);
    } catch (error) {
      announce(`  could not serve the device preview: ${(error as Error).message}`);
    } finally {
      serving = false;
    }
  };
  const previewTimer = setInterval(() => void servePreview(), intervals.poll);
  previewTimer.unref();

  write(`Run ${runId}\n`);
  void servePreview();
  try {
    for (;;) {
      let view: RunView;
      try {
        view = await client.view(after);
      } catch (error) {
        // The workerd tab builds and starts the run's runner; until then, and after it stops,
        // wait.
        if (after > 0) {
          write(
            `${time()}  the runner does not answer (${(error as Error).message}); see the workerd tab. Checking again in ${intervals.down / 1000} s.\n`,
          );
        }
        await sleep(intervals.down);
        continue;
      }
      for (const event of view.events) write(`${line(event)}\n`);
      after = view.events.at(-1)?.seq ?? after;
      if (isEnded(view.status)) {
        write(`Run ended: ${view.status}.\n`);
        return 0;
      }
      const prompt = view.prompt;
      // The PR merged: the tab's work is done.
      if (view.status === "pr_merged") {
        write(`${closeFromMac(view)}\n`);
        return 0;
      }
      if (prompt && asked !== prompt.gate) {
        asked = prompt.gate;
        const outcome = await ask(view, prompt);
        if (outcome === "finished" || outcome === "ended") return 0;
        continue;
      }
      await sleep(intervals.poll);
    }
  } finally {
    input.close();
    stopped = true;
    clearInterval(previewTimer);
    viewerServer?.close();
    previewServer?.close();
  }
};
