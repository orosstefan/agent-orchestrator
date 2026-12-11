import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { request as httpsRequest } from "node:https";
import { tmpdir } from "node:os";
import { once } from "node:events";
import { createServer } from "node:http";
import { createServer as createTcpServer } from "node:net";
import { join } from "node:path";
import { PassThrough, Readable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  prompts,
  type Answer,
  type PromptSpec,
  type RunEvent,
  type RunStatus,
  type RunView,
} from "@orchestrator/run-protocol";
import { readRunSpanLines, readTrace } from "../src/telemetry.ts";
import { followRun, type FollowOptions, type RunClient } from "../src/run-tab.ts";

// A self-signed certificate for the preview's MagicDNS name, as `tailscale cert` would print one.
const previewName = "host.tail1234.ts.net";
const selfSigned = (() => {
  const dir = mkdtempSync(join(tmpdir(), "or-cert-"));
  execFileSync(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-days",
      "1",
      "-subj",
      `/CN=${previewName}`,
      "-addext",
      `subjectAltName=DNS:${previewName}`,
      "-keyout",
      join(dir, "key.pem"),
      "-out",
      join(dir, "cert.pem"),
    ],
    { stdio: "ignore" },
  );
  const pair = {
    cert: readFileSync(join(dir, "cert.pem"), "utf8"),
    key: readFileSync(join(dir, "key.pem"), "utf8"),
  };
  rmSync(dir, { recursive: true, force: true });
  return pair;
})();
const tls = {
  tailscaleName: () => previewName,
  certificate: async () => selfSigned,
};
// GET over TLS to the loopback address, checking the certificate against the MagicDNS name.
const getTls = (port: number, path = "/") =>
  new Promise<string>((resolve, reject) => {
    httpsRequest(
      {
        host: "127.0.0.1",
        servername: previewName,
        port,
        path,
        ca: selfSigned.cert,
        checkServerIdentity: () => undefined,
      },
      (response) => {
        let body = "";
        response.on("data", (chunk) => (body += chunk));
        response.on("end", () => resolve(body));
      },
    )
      .on("error", reject)
      .end();
  });

const viewer = "/view/r1/0123456789abcdef0123456789abcdef/";
const event = (seq: number, status: RunStatus, message: string, prompt?: PromptSpec): RunEvent => ({
  seq,
  at: `2026-12-01T18:00:0${seq}.000Z`,
  status,
  message,
  ...(prompt ? { prompt } : {}),
});

// A run that pauses at its second event with `prompt`, and moves on to `next` once answered,
// here or elsewhere (`moveOn`).
const pausing = (
  status: RunStatus,
  prompt: PromptSpec,
  { next = "closed", canFinish = false }: { next?: RunStatus; canFinish?: boolean } = {},
) => {
  let answered = false;
  const answers: Answer[] = [];
  const reply = {
    status: 200,
    body: { sent: "decision" } as Record<string, unknown>,
  };
  const client: RunClient = {
    view: async (after) => {
      const events = [
        event(1, "preparing", "Dispatched"),
        event(2, status, `Waiting at ${status}`, prompt),
      ];
      if (answered) events.push(event(3, next, `Moved on to ${next}`));
      return {
        runId: "r1",
        project: "todo-app",
        issue: "TD-05",
        title: "Show completion time",
        builder: "claude",
        reviewer: "codex",
        resolver: "claude",
        status: events.at(-1)!.status,
        events: events.filter((e) => e.seq > after),
        prompt: answered
          ? null
          : {
              gate: 2,
              ...prompt,
              answers: canFinish ? [...prompt.answers, { verb: "finish" }] : prompt.answers,
            },
        canFinish,
        container: "workerd-x",
        viewer,
      } satisfies RunView;
    },
    answer: async (answer) => {
      answers.push(answer);
      if (reply.status === 200) answered = true;
      return reply;
    },
  };
  return { client, answers, reply, moveOn: () => (answered = true) };
};

describe("the run tab", () => {
  let runnerDir: string;
  let output: string;

  beforeEach(() => {
    // A short directory: a unix socket's path has a length limit.
    runnerDir = mkdtempSync("/tmp/or-tab-");
    output = "";
  });
  afterEach(() => rmSync(runnerDir, { recursive: true, force: true }));

  const follow = (client: RunClient, input: Readable | string = "", env?: NodeJS.ProcessEnv) =>
    followRun({
      env,
      runId: "r1",
      client,
      input: typeof input === "string" ? Readable.from([input]) : input,
      write: (text) => (output += text),
      runnerDir,
      intervals: { poll: 5, down: 5, recheck: 20 },
    });

  it("prints the run's steps, refuses what the preview does not take, and approves", async () => {
    const run = pausing("awaiting_ui_review", prompts.preview(), {
      next: "failed",
    });
    const code = await follow(run.client, "huh\nchanges Make the badge blue.\napprove\n");
    expect(code).toBe(0);
    expect(output).toContain("Run r1\n18:00:01  preparing           Dispatched\n");
    expect(output).toContain("18:00:02  awaiting_ui_review  Waiting at awaiting_ui_review\n");
    // Changes go to the builder tab, so this tab asks again.
    expect(output).toContain("  huh is not an answer here. Answer approve.\napprove > ");
    expect(output).toContain("  changes is not an answer here. Answer approve.\napprove > ");
    expect(run.answers).toEqual([{ gate: 2, verb: "approve" }]);
    expect(output).toContain("Moved on to failed\nRun ended: failed.\n");
  });

  it("shows what accept and abandon do, and asks for guidance with retry", async () => {
    const run = pausing(
      "awaiting_decision",
      prompts.decision({
        accept: "opens the PR with these findings",
        abandon: "ends the run without a PR",
      }),
    );
    await follow(run.client, "retry\nretry Use the existing date helper.\n");
    expect(output).toContain(
      "  accept opens the PR with these findings.\n  abandon ends the run without a PR.\nretry <guidance> | accept | abandon > ",
    );
    expect(output).toContain("  retry needs guidance for the builder.\n");
    expect(run.answers).toEqual([
      { gate: 2, verb: "retry", text: "Use the existing date helper." },
    ]);
  });

  it("takes accept only where the run offers it", async () => {
    const run = pausing(
      "awaiting_decision",
      prompts.decision({ abandon: "ends the run without a PR" }),
    );
    await follow(run.client, "accept\nabandon\n");
    expect(output).toContain("retry <guidance> | abandon > ");
    expect(output).toContain("  accept is not an answer here. Answer retry or abandon.\n");
    expect(run.answers).toEqual([{ gate: 2, verb: "abandon" }]);
  });

  it("retries a recovery with or without guidance, and offers finish where the run can finish", async () => {
    const run = pausing("awaiting_recovery", prompts.recovery(), {
      canFinish: true,
    });
    await follow(run.client, "retry\n");
    expect(output).toContain("retry [guidance] | finish > ");
    expect(run.answers).toEqual([{ gate: 2, verb: "retry" }]);
  });

  it("leaves a prompt the run moved past, when it was answered elsewhere", async () => {
    const run = pausing("awaiting_recovery", prompts.recovery());
    const input = new PassThrough();
    const done = follow(run.client, input);
    await expect.poll(() => output).toContain("retry [guidance] > ");
    run.moveOn();
    expect(await done).toBe(0);
    expect(output).toContain("\n  (answered elsewhere)\n");
    expect(output).toContain("Run ended: closed.");
    expect(run.answers).toEqual([]);
  });

  it("says what the runner refused, and moves on when the run already did", async () => {
    const run = pausing("awaiting_decision", prompts.decision({ abandon: "ends the run" }));
    run.reply.status = 409;
    run.reply.body = { error: "This prompt was already answered." };
    const input = new PassThrough();
    const done = follow(run.client, input);
    input.write("abandon\n");
    await expect.poll(() => output).toContain("  This prompt was already answered.\n");
    run.moveOn();
    expect(await done).toBe(0);
    expect(output).toContain("Run ended: closed.");
  });

  it("records an error span named run follow when sending the answer throws", async () => {
    const run = pausing("awaiting_decision", prompts.decision({ abandon: "ends the run" }));
    run.client.answer = async () => {
      throw new Error("runner socket closed");
    };
    const env = { XDG_STATE_HOME: join(runnerDir, "state") };
    await expect(follow(run.client, "abandon\n", env)).rejects.toThrow("runner socket closed");
    const [span] = readTrace(env, "todo-app", "TD-05")!.spans;
    expect(span).toMatchObject({
      name: "run follow",
      error: "runner socket closed",
    });
    expect(span.attributes["or.run.id"]).toBe("r1");
  });

  it("records a remote run tab's error in the run's folder, not in a trace of its own", async () => {
    const run = pausing("awaiting_decision", prompts.decision({ abandon: "ends the run" }));
    run.client.answer = async () => {
      throw new Error("runner socket closed");
    };
    mkdirSync(join(runnerDir, "r1"));
    const env = {
      CTRL_SPANS_IN_RUN: "1",
      HOME: runnerDir,
      OR_RUNNER_DIR: runnerDir,
      XDG_STATE_HOME: join(runnerDir, "state"),
    };
    await expect(follow(run.client, "abandon\n", env)).rejects.toThrow("runner socket closed");
    expect(readTrace(env, "todo-app", "TD-05")).toBeUndefined();
    expect(readRunSpanLines(env, "r1")).toHaveLength(1);
  });

  it("says to close a merged run from the Mac, and closes nothing itself", async () => {
    const merged = pausing("pr_merged", prompts.pr(), { canFinish: true });
    let answered = 0;
    merged.client.answer = async () => {
      answered += 1;
      return { status: 200, body: {} };
    };
    expect(await follow(merged.client)).toBe(0);
    expect(output).toContain("PR merged. Close TD-05 from the Mac: ctrl close todo-app TD-05\n");
    expect(output).not.toContain("finish > ");
    expect(answered).toBe(0);
  });

  it("answers finish at a gate with the close command, and sends nothing", async () => {
    const run = pausing("awaiting_recovery", prompts.recovery(), {
      canFinish: true,
    });
    expect(await follow(run.client, "finish\n")).toBe(0);
    expect(output).toContain(
      "  Once the PR merged, close TD-05 from the Mac: ctrl close todo-app TD-05\n",
    );
    expect(run.answers).toEqual([]);
  });

  it("serves the viewer on a loopback port, and prints the private link", async () => {
    mkdirSync(join(runnerDir, "r1"));
    writeFileSync(
      join(runnerDir, "preview.url"),
      "https://remote-host.tailnet-1234.ts.net\nTailscale\n",
    );
    const page = createServer((_request, response) => response.end("viewer page"));
    page.listen(join(runnerDir, "r1", "viewer.sock"));
    await once(page, "listening");
    const run = pausing("awaiting_ui_review", prompts.preview());
    const input = new PassThrough();
    const done = follow(run.client, input);
    await expect.poll(() => output).toContain("approve > ");
    const link = /on this machine: (http:\/\/127\.0\.0\.1:\d+\S+)/.exec(output)![1];
    expect(link).toMatch(new RegExp(`${viewer}$`));
    expect(await (await fetch(link)).text()).toBe("viewer page");
    expect(output).toContain(`through Tailscale: https://remote-host.tailnet-1234.ts.net${viewer}`);
    expect(output).toContain("You can click through the app until you answer");
    input.end("approve\n");
    await done;
    page.close();
    // The bridge closes with the tab.
    await expect(fetch(link)).rejects.toThrow();
  });

  it("prints the private link when the gateway starts during a preview", async () => {
    const run = pausing("awaiting_ui_review", prompts.preview());
    const input = new PassThrough();
    const done = follow(run.client, input);
    await expect.poll(() => output).toContain("approve > ");
    expect(output).not.toContain("through Tailscale:");
    writeFileSync(
      join(runnerDir, "preview.url"),
      "https://remote-host.tailnet-1234.ts.net\nTailscale\n",
    );
    await expect
      .poll(() => output)
      .toContain(
        `\n  through Tailscale: https://remote-host.tailnet-1234.ts.net${viewer}\napprove > `,
      );
    input.end("approve\n");
    await done;
    expect(run.answers).toEqual([{ gate: 2, verb: "approve" }]);
  });

  it("waits quietly for a runner that is starting, and says so when it stops answering", async () => {
    let state: "starting" | "up" | "down" | "ended" = "starting";
    let calls = 0;
    const run = pausing("building", prompts.pr());
    const client: RunClient = {
      view: async (after) => {
        calls += 1;
        if (state === "starting" || state === "down") throw new Error("connection refused");
        const status = state === "ended" ? "closed" : "building";
        return { ...(await run.client.view(after)), prompt: null, status };
      },
      answer: run.client.answer,
    };
    const done = follow(client, new PassThrough());
    await expect.poll(() => calls).toBeGreaterThan(2);
    expect(output).toBe("Run r1\n");
    state = "up";
    await expect.poll(() => output).toContain("Dispatched");
    state = "down";
    await expect
      .poll(() => output)
      .toMatch(
        /the runner does not answer \(connection refused\); see the workerd tab\. Checking again in 0\.005 s\./,
      );
    state = "ended";
    expect(await done).toBe(0);
    expect(output).toContain("Run ended: closed.");
  });

  it("ends when its input ends at a prompt", async () => {
    const run = pausing("awaiting_decision", prompts.decision({ abandon: "ends the run" }));
    expect(await follow(run.client, "")).toBe(0);
    expect(run.answers).toEqual([]);
  });

  describe("a device preview", () => {
    // A free port for the run's last block port, so DEV_PORT_BASE is 19 below it.
    const freePort = async () => {
      const probe = createTcpServer().listen(0, "127.0.0.1");
      await once(probe, "listening");
      const { port } = probe.address() as { port: number };
      probe.close();
      await once(probe, "close");
      return port;
    };
    const run = () => pausing("awaiting_ui_review", prompts.preview());
    const followWith = (client: RunClient, input: Readable, extra: Partial<FollowOptions>) =>
      followRun({
        runId: "r1",
        client,
        input,
        write: (text) => (output += text),
        runnerDir,
        intervals: { poll: 5, down: 5, recheck: 20 },
        ...extra,
      });
    const previewRun = async (base: number) => {
      mkdirSync(join(runnerDir, "r1"));
      writeFileSync(
        join(runnerDir, "r1", "dev.json"),
        JSON.stringify({ DEV_NAME: "x", DEV_PORT_BASE: String(base) }),
      );
      const app = createServer((request, response) => response.end(`app ${request.url}`));
      app.listen(join(runnerDir, "r1", "preview.sock"));
      await once(app, "listening");
      return app;
    };

    it("serves preview.sock on the Tailscale address at the block's last port, until the tab ends", async () => {
      const port = await freePort();
      const app = await previewRun(port - 19);
      const input = new PassThrough();
      const done = followWith(run().client, input, {
        ...tls,
        tailscaleIp: () => "127.0.0.1",
        allowPeer: async () => true,
      });
      await expect.poll(() => output).toContain("approve > ");
      await expect
        .poll(() => output)
        .toContain(`device preview served at https://${previewName}:${port}\n`);
      expect(await getTls(port, "/bundle.js?x=1")).toBe("app /bundle.js?x=1");
      // Plain HTTP gets no answer.
      await expect(fetch(`http://127.0.0.1:${port}/`)).rejects.toThrow();
      // The key is never written to the run's folder.
      expect(readdirSync(join(runnerDir, "r1")).sort()).toEqual(["dev.json", "preview.sock"]);
      input.end("approve\n");
      await done;
      app.close();
      await expect(getTls(port)).rejects.toThrow();
    });

    it("forwards only the person's own devices", async () => {
      const port = await freePort();
      const app = await previewRun(port - 19);
      const input = new PassThrough();
      const peers: (string | undefined)[] = [];
      const done = followWith(run().client, input, {
        ...tls,
        tailscaleIp: () => "127.0.0.1",
        allowPeer: async (peer) => {
          peers.push(peer);
          return false;
        },
      });
      await expect
        .poll(() => output)
        .toContain(`device preview served at https://${previewName}:${port}\n`);
      // Another member's device: the connection is dropped before it reaches the sandbox.
      await expect(getTls(port)).rejects.toThrow();
      expect(peers.length).toBeGreaterThan(0);
      input.end("approve\n");
      await done;
      app.close();
    });

    it("says how to start Tailscale when it is not running, and the run goes on", async () => {
      const app = await previewRun(await freePort());
      const code = await followWith(run().client, Readable.from(["approve\n"]), {
        tailscaleIp: () => undefined,
      });
      app.close();
      expect(code).toBe(0);
      expect(output).toContain("Tailscale is not running on this host");
      expect(output).toContain("Start it with: tailscale up");
      expect(output.match(/Tailscale is not running/g)).toHaveLength(1);
      expect(output).toContain("  sent.\n");
    });

    it("says how to turn on HTTPS certificates when Tailscale cannot issue one, and keeps trying", async () => {
      const port = await freePort();
      const app = await previewRun(port - 19);
      let attempts = 0;
      const input = new PassThrough();
      const done = followWith(run().client, input, {
        ...tls,
        tailscaleIp: () => "127.0.0.1",
        allowPeer: async () => true,
        certificate: async () => {
          if (++attempts < 3)
            throw new Error(
              "HTTPS certificates are off. Turn on HTTPS certificates in the Tailscale admin console's DNS settings",
            );
          return selfSigned;
        },
      });
      await expect.poll(() => output).toContain("device preview served at https://");
      expect(output).toContain("DNS settings");
      expect(output.match(/could not serve the device preview/g)).toHaveLength(1);
      expect(await getTls(port)).toBe("app /");
      input.end("approve\n");
      await done;
      app.close();
    });

    it("serves nothing for a run without preview.sock", async () => {
      let asked = false;
      await followWith(run().client, Readable.from(["approve\n"]), {
        tailscaleIp: () => {
          asked = true;
          return "127.0.0.1";
        },
      });
      expect(asked).toBe(false);
      expect(output).not.toContain("device preview");
    });
  });
});

describe("a device preview stop", () => {
  const withPreview = (viewerLink: string | null) => {
    const run = pausing("awaiting_ui_review", prompts.preview());
    const view = run.client.view;
    run.client.view = async (after) => ({
      ...(await view(after)),
      viewer: viewerLink,
      preview: {
        device: "ios",
        port: 8081,
        link: "app://expo-development-client/?url=${url}",
      },
    });
    return run;
  };

  it("prints the link, a QR code, and opens it once, with no viewer links", async () => {
    const dir = mkdtempSync("/tmp/or-tab-");
    mkdirSync(join(dir, "r1"));
    writeFileSync(
      join(dir, "r1", "dev.json"),
      JSON.stringify({ DEV_NAME: "x", DEV_PORT_BASE: "3000" }),
    );
    let output = "";
    const opened: string[] = [];
    await followRun({
      runId: "r1",
      client: withPreview(null).client,
      input: Readable.from(["approve\n"]),
      write: (text) => (output += text),
      runnerDir: dir,
      ...tls,
      tailscaleIp: () => "100.64.0.9",
      intervals: { poll: 5, down: 5, recheck: 20 },
      openOnDevice: async (link) => {
        opened.push(link);
        return "Opened the link on the iPhone plugged in by cable.";
      },
    });
    rmSync(dir, { recursive: true, force: true });
    const link = "app://expo-development-client/?url=https%3A%2F%2Fhost.tail1234.ts.net%3A3019";
    expect(output).toContain(`Open on the iPhone: ${link}\n`);
    expect(output).toContain("▀");
    expect(output).toContain("Scan it with the iPhone's camera while Tailscale is on.");
    expect(output).toContain("Opened the link on the iPhone plugged in by cable.");
    expect(opened).toEqual([link]);
    expect(output).not.toContain("127.0.0.1");
  });
});
