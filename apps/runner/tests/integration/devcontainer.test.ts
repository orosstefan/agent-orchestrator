// A project's dev container: the run's sandbox starts from an image built FROM ${BASE_IMAGE} on
// the orchestrator's, with its containerEnv in every command, and reaches the machine's services
// at host.docker.internal.
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { runIdFor } from "@orchestrator/run-protocol";
import {
  buildTestImage,
  client,
  fixture,
  inContainer,
  removeContainers,
  startRunner,
  testImage,
  type Runner,
} from "./harness.ts";

const devImage = "or-dev-integration:test";
let runner: Runner;
let machine: Server;
let port = 0;
const containers: string[] = [];

beforeAll(async () => {
  buildTestImage();
  // The project's Dockerfile installs a tool on top of the orchestrator's image.
  const context = mkdtempSync(join(tmpdir(), "devc-"));
  writeFileSync(
    join(context, "Dockerfile"),
    "ARG BASE_IMAGE=unset\nFROM ${BASE_IMAGE}\nRUN printf '#!/bin/sh\\necho devtool ok\\n' > /usr/local/bin/devtool && chmod +x /usr/local/bin/devtool\n",
  );
  execFileSync("docker", [
    "build",
    "-q",
    "-t",
    devImage,
    "--build-arg",
    `BASE_IMAGE=${testImage}`,
    context,
  ]);
  rmSync(context, { recursive: true, force: true });
  // A service on the machine, as initializeCommand would start.
  machine = createServer((_, res) => res.end("machine ok"));
  await new Promise<void>((done) => machine.listen(0, "0.0.0.0", done));
  port = (machine.address() as { port: number }).port;
  runner = await startRunner("devcontainer", {
    image: devImage,
    env: { DEV_ENV: JSON.stringify({ API_URL: `http://host.docker.internal:${port}` }) },
  });
}, 300_000);

afterAll(async () => {
  await runner?.stop();
  machine?.close();
  if (!process.env.KEEP_CONTAINERS) removeContainers(containers);
});

it("runs in the project's image with its containerEnv, and reaches the machine", async () => {
  const api = client(runner);
  const base = fixture(
    {
      ".fake/builder.sh": [
        "devtool > /workspace/runs/devtool",
        'printf %s "$API_URL" > /workspace/runs/builder-api-url',
        'curl -sS -m 10 "$API_URL" > /workspace/runs/machine',
        "echo hello > feature.txt; echo done",
      ].join("; "),
      ".fake/reviewer.sh": `echo '{"verdict":"pass","findings":[]}' > "$VERDICT"; echo looks good`,
      "check.sh": 'printf %s "$API_URL" > /workspace/runs/check-api-url; echo check ok',
    },
    runner,
  );
  const runId = runIdFor(`dc${Date.now().toString(36)}`, "t-1", "0123456789abcdef");
  expect(
    await api.submit({
      runId,
      runNumber: 1,
      project: "devcontainer",
      issue: "t-1",
      title: "Dev container",
      description: "## Goal\nA fixture change.",
      acceptance: "- [ ] feature.txt exists.",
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
      pack: base.pack,
    }),
  ).toMatchObject({ status: 201 });
  const { container } = await api.view(runId);
  containers.push(container);
  await api.waitFor(runId, ["pr_open"]);
  const url = `http://host.docker.internal:${port}`;
  // The project's tool, and the orchestrator's tools, which took the run to its PR.
  expect(inContainer(container, "cat /workspace/runs/devtool")).toBe("devtool ok");
  expect(inContainer(container, "cat /workspace/runs/builder-api-url")).toBe(url);
  expect(inContainer(container, "cat /workspace/runs/check-api-url")).toBe(url);
  expect(inContainer(container, "cat /workspace/runs/machine")).toBe("machine ok");
}, 180_000);
