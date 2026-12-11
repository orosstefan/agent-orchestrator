// ctrl run: a run's own tabs (serve, agent, logs, shell) on the host that holds it, and following,
// answering, or asking a run from anywhere.
import { checkAnswer, type Answer } from "@orchestrator/run-protocol";
import type { IssueCommand } from "../commands.ts";
import {
  herdr,
  localHost,
  orchestratorRoot,
  resolveHost,
  runClient,
  type RunHost,
} from "../host.ts";
import { serveRun, type SpanRecorder } from "../run-serve.ts";
import { closeFromMac, followRun } from "../run-tab.ts";
import { followLog, openShell, runAgent } from "../sandbox-tabs.ts";
import { noteAttributes, noteIssue, recordFailure, recordStep, type Target } from "../telemetry.ts";
import {
  UsageError,
  acting,
  forwardRun,
  hostOfRun,
  parseOptions,
  print,
  runTarget,
  waitForEnter,
  type Ctx,
} from "./shared.ts";

const serve = (runId: string, ctx: Ctx) => {
  const find = runTarget(runId, () => undefined, ctx.env);
  // The run's issue, found once; the limits are recorded in its trace.
  let target: Promise<Target | undefined> | undefined;
  const record: SpanRecorder = (name, startMs, attributes, error) => {
    target ??= find();
    void target.then((found) => {
      if (!found) return;
      if (error === undefined)
        recordStep(ctx.env, found.project, found.issue, name, startMs, attributes);
      else recordFailure(ctx.env, found.project, found.issue, name, startMs, error, attributes);
    });
  };
  return acting(
    "run serve",
    find,
    () => {
      noteAttributes({ "or.run.id": runId });
      return serveRun(
        runId,
        orchestratorRoot(ctx.env),
        ctx.env,
        (text) => ctx.stdout.write(text),
        waitForEnter(ctx),
        record,
        () => runClient(resolveHost(localHost, ctx.env), runId).view(Number.MAX_SAFE_INTEGER),
      );
    },
    ctx.env,
  );
};

// A sandbox tab of a run on this machine: an agent's, a log's, or a shell.
const tab = (tabName: "agent" | "logs" | "shell", args: string[], ctx: Ctx) => {
  const [runId, choice] = args;
  return acting(
    `run ${tabName}` as IssueCommand,
    runTarget(runId, () => undefined, ctx.env),
    () => {
      noteAttributes({ "or.run.id": runId });
      const host = resolveHost(localHost, ctx.env);
      const sandbox = {
        runId,
        client: runClient(host, runId),
        env: ctx.env,
        write: (text: string) => ctx.stderr.write(text),
      };
      if (tabName === "shell" && args.length === 1) return openShell(sandbox);
      if (tabName === "logs" && args.length === 2 && (choice === "checks" || choice === "dev")) {
        return followLog(sandbox, choice);
      }
      if (
        tabName === "agent" &&
        args.length === 2 &&
        (choice === "builder" || choice === "reviewer" || choice === "resolver")
      ) {
        const paneId = ctx.env.HERDR_PANE_ID;
        if (!paneId) throw new Error("ctrl run agent runs in a Herdr pane (HERDR_PANE_ID).");
        return runAgent({ ...sandbox, role: choice, mux: herdr(ctx.env), paneId });
      }
      throw new UsageError(1);
    },
    ctx.env,
  );
};

// Following, answering, or asking a run, on the host that holds it.
const steer = (verbName: "follow" | "answer" | "ask", args: string[], ctx: Ctx) => {
  const { positional, options } = parseOptions(args, ["host"]);
  const [runId, verb, ...text] = positional;
  if (!runId || (verbName === "follow" ? positional.length !== 1 : !verb)) {
    throw new UsageError(1);
  }
  let host: RunHost | undefined;
  return acting(
    `run ${verbName}`,
    runTarget(runId, () => host, ctx.env),
    async () => {
      noteAttributes({ "or.run.id": runId });
      host = hostOfRun(runId, options.host, ctx.env);
      const runHost = host;
      // A run on another host is followed and answered there, in its own runtime, which
      // reaches its runner directly.
      if (runHost.ssh) {
        return forwardRun(
          runHost,
          runId,
          ["run", verbName, ...positional, "--host", localHost],
          ctx,
        );
      }
      const client = runClient(runHost, runId);
      if (verbName === "follow") {
        return followRun({
          runId,
          client,
          input: ctx.stdin,
          write: (output) => ctx.stdout.write(output),
          runnerDir: runHost.runnerDir,
          env: ctx.env,
        });
      }
      const view = await client.view(0);
      noteIssue(view.project, view.issue);
      // A request for the builder, as if typed in its tab; the runner checks the run is at its
      // PR prompt and the builder is in no turn.
      if (verbName === "ask") {
        const request = [verb, ...text].join(" ");
        const sent = await runHost.call(runId, "POST", `/runs/${runId}/ask`, { text: request });
        if (sent.status !== 200) throw new Error(String(sent.body.error));
        print(ctx, { runId, request });
        return 0;
      }
      const answer = {
        gate: view.prompt?.gate ?? -1,
        verb,
        ...(text.length ? { text: text.join(" ") } : {}),
      } as Answer;
      const checked = checkAnswer(view.prompt, answer);
      if ("refusal" in checked) throw new Error(checked.refusal);
      // A run is closed with ctrl close where its issue is, never by an answer.
      if ("finish" in checked) {
        print(ctx, closeFromMac(view, view.status === "pr_merged"));
        return 0;
      }
      const sent = await client.answer(answer);
      if (sent.status !== 200) throw new Error(String(sent.body.error));
      print(ctx, { runId, gate: answer.gate, verb });
      return 0;
    },
    ctx.env,
  );
};

export const run = async (args: string[], ctx: Ctx): Promise<number> => {
  const [verb, ...rest] = args;
  if (verb === "serve" && rest.length === 1) return serve(rest[0], ctx);
  if ((verb === "agent" || verb === "logs" || verb === "shell") && rest.length >= 1) {
    return tab(verb, rest, ctx);
  }
  if (verb === "follow" || verb === "answer" || verb === "ask") return steer(verb, rest, ctx);
  throw new UsageError();
};
