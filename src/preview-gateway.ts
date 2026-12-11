// `ctrl preview serve`: one preview gateway per host, in the foreground of its own tab. It routes
// /view/<run id>/<token>/ to that run's viewer socket, WebSocket included; the run's viewer checks
// the token. It listens on plain HTTP on 127.0.0.1 only, behind `tailscale serve`, which serves it
// with HTTPS to the person's tailnet and sends the connecting person's login in
// Tailscale-User-Login. Only the login of the user who owns this machine in Tailscale gets in.
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createServer, request, type IncomingMessage, type ServerResponse } from "node:http";
import { connect, type AddressInfo } from "node:net";
import { run } from "./process.ts";
import { previewLinkFile, runFolder, runnerDirFor } from "./run-host.ts";

export type GatewayConfig = {
  runnerDir: string;
  port: number;
  // This machine's MagicDNS name, and the Tailscale login of its owner.
  hostname: string;
  owner: string;
};

// How the gateway is reached, recorded next to its link for the run tabs.
export const previewMode = "Tailscale";

const bind = "127.0.0.1";

type TailscaleStatus = {
  BackendState?: string;
  Self?: { DNSName?: string; UserID?: number };
  User?: Record<string, { LoginName?: string }>;
};
type ServeStatus = {
  TCP?: Record<string, { HTTPS?: boolean }>;
  Web?: Record<string, { Handlers?: Record<string, { Proxy?: string }> }>;
  AllowFunnel?: Record<string, boolean>;
};

const tailscale = (env: NodeJS.ProcessEnv, args: string[]): unknown => {
  const command = `tailscale ${args.join(" ")} --json`;
  let output: string;
  try {
    output = run("tailscale", [...args, "--json"], { env }).stdout;
  } catch (error) {
    throw new Error(
      `Could not read Tailscale (${command}): ${(error as Error).message}. Install Tailscale and start it with: tailscale up`,
    );
  }
  try {
    return JSON.parse(output || "{}");
  } catch {
    throw new Error(`${command} did not print JSON.`);
  }
};

// The gateway's settings, from the host's environment and Tailscale's configuration; throws with
// the command that fixes what is wrong.
export const gatewayConfig = (env: NodeJS.ProcessEnv): GatewayConfig => {
  const port = Number(env.OR_PREVIEW_PORT ?? 8790);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error("OR_PREVIEW_PORT must be a port number.");
  }
  const status = tailscale(env, ["status"]) as TailscaleStatus;
  if (status.BackendState !== "Running") {
    throw new Error("Tailscale is not running. Start it with: tailscale up");
  }
  const hostname = (status.Self?.DNSName ?? "").replace(/\.$/, "");
  const owner =
    status.Self?.UserID === undefined ? undefined : status.User?.[status.Self.UserID]?.LoginName;
  if (!hostname || !owner) {
    throw new Error("`tailscale status --json` names no MagicDNS name or owner for this machine.");
  }
  const serve = tailscale(env, ["serve", "status"]) as ServeStatus;
  const fix = `Run once on this host: tailscale serve --bg --https=443 http://127.0.0.1:${port}`;
  const handler = Object.entries(serve.Web ?? {}).find(
    ([key, web]) =>
      key.endsWith(":443") &&
      serve.TCP?.["443"]?.HTTPS === true &&
      Object.values(web.Handlers ?? {}).some((h) =>
        new RegExp(`^(?:http://)?(?:127\\.0\\.0\\.1|localhost):${port}/?$`).test(h.Proxy ?? ""),
      ),
  );
  if (!handler) {
    throw new Error(`No tailscale serve handler forwards HTTPS 443 to 127.0.0.1:${port}. ${fix}`);
  }
  if (serve.AllowFunnel?.[handler[0]]) {
    throw new Error(
      `Tailscale funnel is on for ${handler[0]}, which would put previews on the public internet. Turn it off with: tailscale funnel --https=443 off`,
    );
  }
  return {
    runnerDir: runnerDirFor(env.HOME ?? "", env),
    port,
    hostname,
    owner,
  };
};

// Starts the gateway and advertises its origin to the run tabs. `close` stops it and takes the
// link away.
export const startGateway = async (config: GatewayConfig) => {
  // The socket to forward to, or the status to refuse with.
  type Route = { socketPath: string } | { refuse: readonly [number, string] };
  const route = (incoming: IncomingMessage): Route => {
    if (incoming.headers["tailscale-user-login"] !== config.owner) {
      return { refuse: [403, "Forbidden"] };
    }
    const host = incoming.headers.host?.split(":")[0];
    const match = /^\/view\/([a-z0-9][a-z0-9-]{0,62})\/[0-9a-f]{32}(?:[/?]|$)/.exec(
      incoming.url ?? "",
    );
    if (host !== config.hostname || !match) return { refuse: [404, "Not Found"] };
    try {
      return { socketPath: runFolder(config.runnerDir, match[1]).viewer };
    } catch {
      return { refuse: [404, "Not Found"] };
    }
  };

  const handle = async (incoming: IncomingMessage, response: ServerResponse) => {
    const routed = route(incoming);
    if ("refuse" in routed) {
      response.writeHead(routed.refuse[0]).end();
      return;
    }
    const upstream = request(
      {
        socketPath: routed.socketPath,
        path: incoming.url,
        method: incoming.method,
        headers: incoming.headers,
      },
      (remote) => {
        response.writeHead(remote.statusCode ?? 502, remote.headers);
        remote.on("error", () => response.destroy()).pipe(response);
      },
    );
    upstream.on("error", () => {
      if (response.headersSent) response.destroy();
      else response.writeHead(502).end();
    });
    response.on("close", () => upstream.destroy());
    incoming.pipe(upstream);
  };

  const server = createServer((incoming, response) => void handle(incoming, response));

  server.on("upgrade", (incoming: IncomingMessage, client, head: Buffer) => {
    client.on("error", () => client.destroy());
    const routed = route(incoming);
    if ("refuse" in routed) {
      client.end(`HTTP/1.1 ${routed.refuse[0]} ${routed.refuse[1]}\r\nConnection: close\r\n\r\n`);
      return;
    }
    const upstream = connect(routed.socketPath);
    upstream.once("connect", () => {
      const headers = [`${incoming.method} ${incoming.url} HTTP/${incoming.httpVersion}`];
      for (let i = 0; i < incoming.rawHeaders.length; i += 2) {
        headers.push(`${incoming.rawHeaders[i]}: ${incoming.rawHeaders[i + 1]}`);
      }
      upstream.write(`${headers.join("\r\n")}\r\n\r\n`);
      upstream.write(head);
      client.pipe(upstream).pipe(client);
    });
    upstream.on("error", () => client.destroy());
    client.on("error", () => upstream.destroy());
    upstream.on("close", () => client.destroy());
    client.on("close", () => upstream.destroy());
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(config.port, bind, resolve);
  });

  // The run tabs print preview links from this file while the gateway runs.
  const origin = `https://${config.hostname}`;
  const linkFile = previewLinkFile(config.runnerDir);
  mkdirSync(config.runnerDir, { recursive: true, mode: 0o700 });
  const marker = `${config.runnerDir}/preview.${process.pid}.url`;
  writeFileSync(marker, `${origin}\n${previewMode}\n${process.pid}\n`, { mode: 0o600 });
  renameSync(marker, linkFile);

  return {
    port: (server.address() as AddressInfo).port,
    address: (server.address() as AddressInfo).address,
    origin,
    close: async () => {
      try {
        if (readFileSync(linkFile, "utf8").split("\n")[0] === origin)
          rmSync(linkFile, { force: true });
      } catch {}
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    },
  };
};

// Runs the gateway until the tab closes or Ctrl-C.
export const servePreviews = async (env: NodeJS.ProcessEnv, write: (text: string) => void) => {
  const config = gatewayConfig(env);
  const gateway = await startGateway(config);
  write(
    `Listening on http://${bind}:${gateway.port} for ${gateway.origin} (through ${previewMode})\n`,
  );
  const signal = await new Promise<NodeJS.Signals>((resolve) => {
    for (const name of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.once(name, resolve);
  });
  await gateway.close();
  write(`Stopped (${signal}).\n`);
  return 0;
};
