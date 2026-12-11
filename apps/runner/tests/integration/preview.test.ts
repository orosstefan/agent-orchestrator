// A device-preview run through the real Worker, Run object, workerd's container transport, and a
// Docker sandbox: HTTP and a WebSocket sent to the preview socket reach the declared port in the
// sandbox. Run with `nx integration runner`.
import { afterAll, beforeAll, expect, it } from "vitest";
import { runIdFor, type Job } from "@orchestrator/run-protocol";
import {
  buildTestImage,
  client,
  fixture,
  inContainer,
  removeContainers,
  startRunner,
  type Runner,
} from "./harness.ts";

const prefix = `pv${Date.now().toString(36)}`;
const runId = runIdFor(prefix, "t-1", "0123456789abcdef");
const address = "http://100.64.0.1:56019";
const containers: string[] = [];
let runner: Runner;
let api: ReturnType<typeof client>;

beforeAll(async () => {
  buildTestImage();
  runner = await startRunner("preview", { preview: runId, env: { PREVIEW_URL: address } });
  api = client(runner);
}, 300_000);

afterAll(async () => {
  await runner?.stop();
  if (!process.env.KEEP_CONTAINERS) removeContainers(containers);
});

// The builder's "dev server": websockify serves a page and bridges WebSockets to an echo server,
// on the port the recipe declares, 8081.
const builder = `
echo "OR_PREVIEW_URL=$OR_PREVIEW_URL" > /workspace/runs/preview-env
mkdir -p /workspace/app && echo "app bundle" > /workspace/app/index.html
echo "Served." >> README.md
setsid nohup socat TCP-LISTEN:5902,bind=127.0.0.1,fork,reuseaddr EXEC:cat >/dev/null 2>&1 </dev/null &
setsid nohup websockify --web /workspace/app 0.0.0.0:8081 127.0.0.1:5902 >/dev/null 2>&1 </dev/null &
for _ in $(seq 1 100); do curl -s -o /dev/null http://127.0.0.1:8081/index.html && break; sleep 0.1; done
echo 'Built'`;

it("reaches the declared sandbox port with HTTP and a WebSocket, and sets OR_PREVIEW_URL", async () => {
  const base = fixture(
    {
      "README.md": "# Fixture\n",
      ".fake/builder.sh": builder,
      ".fake/reviewer.sh": `echo '{"verdict":"pass","findings":[]}' > "$VERDICT"; echo looks good`,
      "check.sh": "true",
    },
    runner,
  );
  const submission: Job & { pack: string } = {
    runId,
    runNumber: 1,
    project: prefix,
    issue: "t-1",
    title: "Device preview",
    description: "## Goal\nServe the app.",
    acceptance: "- [ ] served.",
    ui: false,
    repo: base.repo,
    baseBranch: "staging",
    baseCommit: base.baseCommit,
    check: "bash check.sh",
    git: { name: "Ada Dev", email: "ada@example.test" },
    builder: "claude",
    reviewer: "codex",
    resolver: "claude",
    repairs: 1,
    preview: { device: "ios", port: 8081, link: "app://dev?url=${url}" },
    pack: base.pack,
  };
  expect(await api.submit(submission)).toMatchObject({ status: 201 });
  const { container } = await api.view(runId);
  containers.push(container);
  await api.waitFor(runId, ["pr_open"]);

  expect(inContainer(container, "cat /workspace/runs/preview-env")).toBe(
    `OR_PREVIEW_URL=${address}`,
  );
  const page = await fetch(`${runner.previewUrl}/index.html`);
  expect(page.status).toBe(200);
  expect(await page.text()).toBe("app bundle\n");
  expect(await echo(`${runner.previewUrl.replace("http", "ws")}/`, "frame")).toBe("frame");
  // The API stays off the preview socket.
  expect((await fetch(`${runner.previewUrl}/runs/${runId}`)).status).not.toBe(200);
  expect((await api.close(runId)).status).toBe(200);
}, 240_000);

// One binary frame through the preview's WebSocket, which the sandbox's echo server returns.
const echo = (url: string, text: string) =>
  new Promise<string>((resolve, reject) => {
    const socket = new WebSocket(url, ["binary"]);
    socket.binaryType = "arraybuffer";
    const timer = setTimeout(() => reject(new Error(`No echo from ${url}`)), 10_000);
    socket.onopen = () => socket.send(new TextEncoder().encode(text));
    socket.onmessage = (message) => {
      clearTimeout(timer);
      resolve(new TextDecoder().decode(message.data as ArrayBuffer));
      socket.close();
    };
    socket.onerror = () => reject(new Error(`WebSocket to ${url} failed`));
  });
