import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { once } from "node:events";
import { createServer, request, type Server } from "node:http";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { gatewayConfig, startGateway } from "../src/preview-gateway.ts";

const hostname = "remote-host.tailnet-1234.ts.net";
const owner = "me@example.test";
const token = "a".repeat(32);
const viewers: Server[] = [];
const gateways: { close: () => Promise<unknown> }[] = [];
let root: string;
let bin: string;

// A fake `tailscale` that prints the JSON in status.json and serve.json of its folder.
const status = (overrides: Record<string, unknown> = {}) => ({
  BackendState: "Running",
  Self: { DNSName: `${hostname}.`, UserID: 7 },
  User: { "7": { LoginName: owner }, "8": { LoginName: "other@example.test" } },
  ...overrides,
});
const serving = (overrides: Record<string, unknown> = {}) => ({
  TCP: { "443": { HTTPS: true } },
  Web: {
    [`${hostname}:443`]: {
      Handlers: { "/": { Proxy: "http://127.0.0.1:8790" } },
    },
  },
  ...overrides,
});
const tailscale = (state: unknown, serve: unknown) => {
  writeFileSync(join(bin, "status.json"), JSON.stringify(state));
  writeFileSync(join(bin, "serve.json"), JSON.stringify(serve));
};
const config = (env: Record<string, string> = {}) =>
  gatewayConfig({
    PATH: `${bin}:${process.env.PATH}`,
    OR_RUNNER_DIR: root,
    ...env,
  });

const start = async () => {
  const gateway = await startGateway({ ...config(), port: 0 });
  gateways.push(gateway);
  return { gateway, port: gateway.port };
};

beforeAll(async () => {
  root = mkdtempSync("/tmp/or-preview-test-");
  bin = join(root, "bin");
  mkdirSync(bin);
  writeFileSync(
    join(bin, "tailscale"),
    `#!/bin/sh
case "$*" in
  "serve status --json") cat "${bin}/serve.json" ;;
  "status --json") cat "${bin}/status.json" ;;
  *) echo "unexpected: $*" >&2; exit 2 ;;
esac
`,
  );
  chmodSync(join(bin, "tailscale"), 0o755);
  tailscale(status(), serving());
  for (const id of ["run-one", "run-two"]) {
    mkdirSync(join(root, id));
    const viewer = createServer((_req, response) => response.end(id));
    viewer.on("upgrade", (_req, socket, head) => {
      socket.write(
        "HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n",
      );
      socket.write(head);
      socket.pipe(socket);
    });
    viewers.push(viewer);
    viewer.listen(join(root, id, "viewer.sock"));
    await once(viewer, "listening");
  }
});

afterAll(async () => {
  for (const gateway of gateways) await gateway.close();
  for (const viewer of viewers) viewer.close();
  if (root) rmSync(root, { force: true, recursive: true });
});

const get = (port: number, path: string, headers: Record<string, string> = {}) =>
  new Promise<{ status: number | undefined; body: string }>((resolve, reject) => {
    request(
      {
        hostname: "127.0.0.1",
        port,
        path,
        headers: { host: hostname, ...headers },
      },
      (res) => {
        res.setEncoding("utf8");
        let body = "";
        res.on("data", (chunk: string) => (body += chunk));
        res.once("end", () => resolve({ status: res.statusCode, body }));
      },
    )
      .once("error", reject)
      .end();
  });

const login = { "tailscale-user-login": owner };

describe("behind tailscale serve", () => {
  let gateway: Awaited<ReturnType<typeof startGateway>>;
  let port: number;
  beforeAll(async () => {
    ({ gateway, port } = await start());
  });

  it("routes each run's viewer URL to its socket for the machine's owner", async () => {
    expect(readFileSync(join(root, "preview.url"), "utf8")).toBe(
      `https://${hostname}\nTailscale\n${process.pid}\n`,
    );
    await expect(get(port, `/view/run-one/${token}/`, login)).resolves.toEqual({
      status: 200,
      body: "run-one",
    });
    await expect(get(port, `/view/run-two/${token}/`, login)).resolves.toEqual({
      status: 200,
      body: "run-two",
    });
    await expect(get(port, "/runs/run-one", login)).resolves.toMatchObject({
      status: 404,
    });
    await expect(
      get(port, `/view/run-one/${token}/`, {
        ...login,
        host: "other.example.test",
      }),
    ).resolves.toMatchObject({ status: 404 });
  });

  it.each([
    ["no login", {}],
    ["another login", { "tailscale-user-login": "other@example.test" }],
    ["an empty login", { "tailscale-user-login": "" }],
  ])("answers 403 with %s", async (_name, headers) => {
    await expect(get(port, `/view/run-one/${token}/`, headers)).resolves.toMatchObject({
      status: 403,
    });
  });

  it("listens on loopback only", () => {
    expect(gateway.address).toBe("127.0.0.1");
  });

  const upgrade = (headers: Record<string, string>) =>
    new Promise<string>((resolve, reject) => {
      const req = request({
        hostname: "127.0.0.1",
        port,
        path: `/view/run-one/${token}/websockify`,
        headers: {
          host: hostname,
          connection: "Upgrade",
          upgrade: "websocket",
          ...headers,
        },
      });
      req.on("error", reject);
      req.on("response", (response) => resolve(`refused ${response.statusCode}`));
      req.on("upgrade", (response, socket) => {
        expect(response.statusCode).toBe(101);
        socket.once("data", (chunk) => {
          socket.destroy();
          resolve(chunk.toString());
        });
        socket.write("browser traffic");
      });
      req.end();
    });

  it("relays the owner's WebSocket upgrade to the same viewer socket, and refuses others", async () => {
    await expect(upgrade(login)).resolves.toBe("browser traffic");
    await expect(upgrade({})).resolves.toBe("refused 403");
  });

  it("takes its link away when it stops", async () => {
    await gateway.close();
    expect(existsSync(join(root, "preview.url"))).toBe(false);
  });
});

describe("start-up checks", () => {
  it("reads the hostname and owner from Tailscale, and listens on port 8790 by default", () => {
    expect(config({ HOME: "/Users/sample", OR_RUNNER_DIR: "" })).toEqual({
      runnerDir: "/Users/sample/.orchestrator",
      port: 8790,
      hostname,
      owner,
    });
  });

  it("follows OR_PREVIEW_PORT", () => {
    tailscale(
      status(),
      serving({
        Web: {
          [`${hostname}:443`]: {
            Handlers: { "/": { Proxy: "http://127.0.0.1:9000" } },
          },
        },
      }),
    );
    expect(config({ OR_PREVIEW_PORT: "9000" })).toMatchObject({ port: 9000 });
    expect(() => config()).toThrow("tailscale serve --bg --https=443 http://127.0.0.1:8790");
  });

  it.each([
    ["Tailscale is not running", status({ BackendState: "Stopped" }), serving(), "tailscale up"],
    ["no handler is set", status(), {}, "tailscale serve --bg --https=443 http://127.0.0.1:8790"],
    [
      "a handler forwards elsewhere",
      status(),
      serving({
        Web: {
          [`${hostname}:443`]: {
            Handlers: { "/": { Proxy: "http://127.0.0.1:3000" } },
          },
        },
      }),
      "tailscale serve --bg --https=443 http://127.0.0.1:8790",
    ],
    [
      "the handler is on another HTTPS port",
      status(),
      serving({
        TCP: { "8443": { HTTPS: true } },
        Web: {
          [`${hostname}:8443`]: {
            Handlers: { "/": { Proxy: "http://127.0.0.1:8790" } },
          },
        },
      }),
      "tailscale serve --bg --https=443",
    ],
    [
      "funnel is on",
      status(),
      serving({ AllowFunnel: { [`${hostname}:443`]: true } }),
      "tailscale funnel --https=443 off",
    ],
  ])("refuses to start when %s", (_name, state, serve, fix) => {
    tailscale(state, serve);
    expect(() => config()).toThrow(fix);
  });

  it("refuses to start without a tailscale", () => {
    expect(() => gatewayConfig({ PATH: "/nonexistent", OR_RUNNER_DIR: root })).toThrow(
      "Could not read Tailscale",
    );
  });
});
