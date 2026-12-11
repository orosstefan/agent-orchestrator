import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { previewSocket, runFolder, workerdConfig } from "../src/run-host.ts";

const runner = join(import.meta.dirname, "../apps/runner");
const template = readFileSync(join(runner, "workerd/config.capnp"), "utf8");

// A stand-in for the runner's Worker that answers what workerd sends it on preview.sock: it says
// which socket marker and run it was given, and accepts a WebSocket upgrade as an echo.
const worker = `
export default {
  async fetch(request) {
    const headers = {
      socket: request.headers.get("x-or-socket"),
      run: request.headers.get("x-or-run"),
    };
    if (request.headers.get("upgrade") === "websocket") {
      const [client, server] = Object.values(new WebSocketPair());
      server.accept();
      server.addEventListener("message", (event) => server.send("echo " + event.data));
      return new Response(null, { status: 101, webSocket: client });
    }
    return Response.json({ ...headers, path: new URL(request.url).pathname });
  },
};`;

// The socket workerd serves for a device-preview run, from the config ctrl run serve writes: the
// generated preview socket itself, in a config whose service is the stand-in Worker.
const previewOnly = (full: string) => {
  const socket = /\(name = "preview"[\s\S]*?\]\)\),/.exec(full);
  if (!socket) throw new Error("The generated config has no preview socket.");
  return `using Workerd = import "/workerd/workerd.capnp";
const config :Workerd.Config = (
  services = [(name = "runner", worker = (
    modules = [(name = "worker.js", esModule = embed "worker.js")],
    compatibilityDate = "2026-11-01"))],
  sockets = [
    ${socket[0]}
  ],
);`;
};

describe("preview.sock under a live workerd", { timeout: 60_000 }, () => {
  let dir: string;
  let workerd: ChildProcess | undefined;
  beforeEach(() => {
    dir = mkdtempSync("/tmp/or-pv-");
  });
  afterEach(() => {
    workerd?.kill("SIGKILL");
    rmSync(dir, { recursive: true, force: true });
  });

  const start = async () => {
    const folder = runFolder(dir, "r1");
    mkdirSync(folder.dir);
    const full = workerdConfig(template, folder, "unix:///d.sock", undefined, true);
    writeFileSync(folder.config, previewOnly(full));
    writeFileSync(join(folder.dir, "worker.js"), worker);
    workerd = spawn(
      join(runner, "node_modules/workerd/bin/workerd"),
      ["serve", "--experimental", folder.config],
      { stdio: "ignore" },
    );
    const socket = previewSocket(folder);
    for (let i = 0; i < 100 && !existsSync(socket); i += 1) {
      await new Promise((done) => setTimeout(done, 100));
    }
    expect(existsSync(socket)).toBe(true);
    return socket;
  };

  // One raw HTTP exchange on the socket, answered up to the end of the headers or the body.
  const exchange = (socket: string, request: string, until: (text: string) => boolean) =>
    new Promise<{ text: string; client: ReturnType<typeof connect> }>((resolve, reject) => {
      const client = connect(socket);
      let text = "";
      client.on("data", (chunk) => {
        text += chunk.toString("latin1");
        if (until(text)) resolve({ text, client });
      });
      client.on("error", reject);
      client.write(request);
    });

  it("marks HTTP requests as the preview's and names the run", async () => {
    const socket = await start();
    const { text, client } = await exchange(
      socket,
      "GET /index.bundle HTTP/1.1\r\nhost: x\r\nx-or-socket: local\r\nx-or-run: other\r\nconnection: close\r\n\r\n",
      (got) => got.includes('"path"'),
    );
    client.destroy();
    // A client's own marker headers never survive: workerd replaces them.
    expect(text).toContain('"socket":"preview"');
    expect(text).toContain('"run":"r1"');
    expect(text).toContain('"path":"/index.bundle"');
  });

  it("carries a WebSocket handshake and its frames", async () => {
    const socket = await start();
    const key = Buffer.from("0123456789abcdef").toString("base64");
    const { text, client } = await exchange(
      socket,
      `GET /message HTTP/1.1\r\nhost: x\r\nupgrade: websocket\r\nconnection: Upgrade\r\nsec-websocket-key: ${key}\r\nsec-websocket-version: 13\r\n\r\n`,
      (got) => got.includes("\r\n\r\n"),
    );
    expect(text.split("\r\n")[0]).toContain("101");
    const accept = createHash("sha1")
      .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest("base64");
    expect(text.toLowerCase()).toContain(`sec-websocket-accept: ${accept.toLowerCase()}`);
    // A masked text frame "hi", answered with the echo frame "echo hi".
    const mask = Buffer.from([1, 2, 3, 4]);
    const payload = Buffer.from("hi").map((byte, i) => byte ^ mask[i % 4]);
    const reply = new Promise<Buffer>((resolve) => client.once("data", resolve));
    client.write(Buffer.concat([Buffer.from([0x81, 0x80 | 2]), mask, payload]));
    const frame = await reply;
    expect(frame.subarray(2).toString()).toBe("echo hi");
    client.destroy();
  });
});
