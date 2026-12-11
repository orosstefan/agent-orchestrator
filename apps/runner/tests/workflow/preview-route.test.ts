import { describe, expect, it } from "vitest";
import type { Job } from "@orchestrator/run-protocol";
import { Run } from "../../src/run.ts";
import worker from "../../src/worker.ts";

// The device preview's route through the Worker and the run's object, in-process: the request
// workerd hands over for preview.sock, with the headers it injects, reaches the declared port in
// the sandbox with its WebSocket upgrade intact.
const job = (preview?: Job["preview"]) =>
  JSON.stringify({ runId: "r1", ui: false, ...(preview ? { preview } : {}) });

const fakeRun = (stored: string | null, running = true) => {
  const meta = new Map<string, string>(stored ? [["job", stored]] : []);
  const ports: number[] = [];
  const fetched: { url: string; request: Request }[] = [];
  const ctx = {
    storage: {
      sql: {
        exec: (query: string, ...args: string[]) => ({
          toArray: () =>
            query.startsWith("SELECT v FROM meta") && meta.has(args[0])
              ? [{ v: meta.get(args[0]) }]
              : [],
        }),
      },
    },
    container: {
      running,
      getTcpPort: (port: number) => {
        ports.push(port);
        return {
          fetch: async (url: string, request: Request) => {
            fetched.push({ url, request });
            return new Response("sandbox");
          },
        };
      },
    },
  };
  const run = new Run(ctx as never, {} as never);
  const env = { RUN: { getByName: (name: string) => (name === "r1" ? run : undefined) } };
  return { env: env as never, ports, fetched };
};

const preview = { device: "ios", port: 8081, link: "app://dev?url=${url}" } as const;
const viaPreview = (headers: Record<string, string> = {}, path = "/index.bundle?platform=ios") =>
  new Request(`http://100.64.0.1:56019${path}`, {
    headers: { "x-or-socket": "preview", "x-or-run": "r1", ...headers },
  });

describe("the device preview route", () => {
  it("sends HTTP to the declared sandbox port at the same path", async () => {
    const { env, ports, fetched } = fakeRun(job(preview));
    const response = await worker.fetch(viaPreview(), env);
    expect(await response.text()).toBe("sandbox");
    expect(ports).toEqual([8081]);
    expect(fetched[0].url).toBe("http://localhost:8081/index.bundle?platform=ios");
  });

  it("passes a WebSocket upgrade through to the declared port", async () => {
    const { env, ports, fetched } = fakeRun(job(preview));
    const request = viaPreview({ upgrade: "websocket", connection: "Upgrade" }, "/message");
    await worker.fetch(request, env);
    expect(ports).toEqual([8081]);
    expect(fetched[0].url).toBe("http://localhost:8081/message");
    // The very request, so its upgrade reaches the sandbox's server.
    expect(fetched[0].request).toBe(request);
    expect(fetched[0].request.headers.get("upgrade")).toBe("websocket");
  });

  it("has nothing for a run without a preview, and 503 while the sandbox is down", async () => {
    const none = fakeRun(job());
    expect((await worker.fetch(viaPreview(), none.env)).status).toBe(404);
    expect(none.ports).toEqual([]);
    const down = fakeRun(job(preview), false);
    expect((await worker.fetch(viaPreview(), down.env)).status).toBe(503);
  });

  it("is reached only through the preview socket's header and a valid run ID", async () => {
    const { env, ports } = fakeRun(job(preview));
    const viewer = viaPreview({ "x-or-socket": "public" });
    expect((await worker.fetch(viewer, env)).status).toBe(404);
    expect((await worker.fetch(viaPreview({ "x-or-run": "../x" }), env)).status).toBe(404);
    expect(ports).toEqual([]);
  });
});
