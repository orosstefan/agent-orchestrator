// ctrl host: what ctrl on another machine asks this one to do for its runs, one JSON object
// each, and the check of a host's readiness.
import { runIdPattern } from "@orchestrator/run-protocol";
import {
  checkHost,
  failures,
  macHerdrVersion,
  notReady,
  sshUnreachable,
  unresolvedHost,
} from "../host-check.ts";
import { HostUnreachable, localHost, resolveHost, Unreachable } from "../host.ts";
import { listSecrets, setSecret } from "../secrets.ts";
import { noteAttributes, readRunSpanLines, recordingErrors, redactText } from "../telemetry.ts";
import {
  UsageError,
  hostOfRun,
  parseOptions,
  pipedInput,
  print,
  readInput,
  runIsHere,
  runTarget,
  type Ctx,
  type Handler,
} from "./shared.ts";

// A project's keys on this host, for the Mac's ctrl secrets --project --host, which checked the
// project's name.
const projectSecrets = async (verb: "set" | "list", args: string[], ctx: Ctx) => {
  const { positional, options } = parseOptions(args, ["project"]);
  if (!options.project || positional.length !== (verb === "set" ? 1 : 0)) {
    throw new UsageError(1);
  }
  if (verb === "set") {
    return setSecret(positional[0], ctx.env, options.project, await pipedInput(ctx));
  }
  print(ctx, { secrets: listSecrets(ctx.env, options.project) });
  return 0;
};

const hostCheck = async (name: string, ctx: Ctx) => {
  let checks;
  try {
    checks = await checkHost(resolveHost(name, ctx.env), macHerdrVersion(ctx.env), ctx.env);
  } catch (error) {
    // A host that cannot be resolved is a failed check, with the JSON report.
    checks =
      error instanceof HostUnreachable
        ? [sshUnreachable(error.host, error.target, error.detail)]
        : [unresolvedHost(name, (error as Error).message)];
  }
  const ok = failures(checks).length === 0;
  print(ctx, { host: name, ok, checks });
  if (ok) return 0;
  ctx.stderr.write(`${notReady(name, checks)}\n`);
  return 1;
};

export const host: Handler = async (args, ctx) => {
  const [operation, runId, ...rest] = args;
  if (operation === "secrets" && (runId === "set" || runId === "list")) {
    return projectSecrets(runId, args.slice(2), ctx);
  }
  if (operation === "check" && args.length <= 2) return hostCheck(runId ?? localHost, ctx);
  if (args.length === 0) throw new UsageError();
  const here = resolveHost(localHost, ctx.env);
  // An error is recorded here, where it happens, in the run's folder; the machine that holds
  // the issue's trace pulls it.
  const hosting = <T>(work: () => Promise<T>) =>
    recordingErrors(
      ctx.env,
      `host ${operation}`,
      runIdPattern.test(runId ?? "") ? runTarget(runId, () => here, ctx.env) : undefined,
      () => {
        noteAttributes({ "or.run.id": runId });
        return work();
      },
    );
  if (operation === "docker" && args.length === 1) {
    print(ctx, { up: await here.dockerUp() });
    return 0;
  }
  if (operation === "preview" && args.length === 1) {
    print(ctx, { up: await here.previewUp() });
    return 0;
  }
  if (args.length < 2) throw new UsageError(1);
  if (operation === "spans" && rest.length === 0) {
    print(ctx, { spans: readRunSpanLines(ctx.env, runId) });
    return 0;
  }
  if (operation === "logs" && rest.length === 0) {
    return hosting(async () => {
      print(ctx, { files: await here.logs(runId) });
      return 0;
    });
  }
  if (operation === "workerd-log" && rest.length === 0) {
    // Redacted here, with the secrets of the host the run ran on.
    print(ctx, { log: redactText(ctx.env, await here.workerdLog(runId)) });
    return 0;
  }
  if (operation === "call" && rest.length === 2) {
    const text = await readInput(ctx);
    return hosting(async () => {
      // A run on another host is called there, through its ctrl host call.
      const target = runIsHere(runId, ctx.env) ? here : hostOfRun(runId, undefined, ctx.env);
      try {
        print(ctx, await target.call(runId, rest[0], rest[1], text ? JSON.parse(text) : undefined));
      } catch (error) {
        if (!(error instanceof Unreachable)) throw error;
        print(ctx, { unreachable: error.reason });
      }
      return 0;
    });
  }
  if (operation === "wait" && rest.length === 1 && /^\d+$/.test(rest[0])) {
    return hosting(async () => {
      print(ctx, { up: await here.waitForRunner(runId, Number(rest[0])) });
      return 0;
    });
  }
  if (operation === "failure" && rest.length === 0) {
    print(ctx, { failure: await here.startFailure(runId) });
    return 0;
  }
  if (operation === "services" && rest.length === 0) {
    print(ctx, { failures: await hosting(() => here.removeServices(runId)) });
    return 0;
  }
  if (operation === "stop" && rest.length <= 1) {
    const stopFailures = await hosting(() => here.stop(runId, rest[0]));
    print(ctx, { stopped: runId, failures: stopFailures });
    return 0;
  }
  throw new UsageError(1);
};
