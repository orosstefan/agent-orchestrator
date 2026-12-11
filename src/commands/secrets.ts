// ctrl secrets: set or list the runner's secrets, or a project's development keys, here or on a
// host.
import { forward, localHost, resolveHost } from "../host.ts";
import { resolveProject } from "../projects.ts";
import { listSecrets, setSecret } from "../secrets.ts";
import { UsageError, parseOptions, pipedInput, print, type Handler } from "./shared.ts";

export const secrets: Handler = async (args, ctx) => {
  const [verb] = args;
  if (verb !== "set" && verb !== "list") throw new UsageError();
  const { positional, options } = parseOptions(args.slice(1), ["host", "project"]);
  if (!(verb === "list" ? positional.length === 0 : positional.length === 1)) {
    throw new UsageError(1);
  }
  // A project's keys are checked against this machine's projects: a host knows none.
  const project = options.project ? resolveProject(options.project, ctx.env).name : undefined;
  if (options.host && options.host !== localHost) {
    const forwarded = await forward(
      resolveHost(options.host, ctx.env),
      project
        ? ["host", "secrets", verb, ...positional, "--project", project]
        : ["secrets", verb, ...positional],
      ctx.env,
      ctx,
    );
    return forwarded.status;
  }
  if (verb === "set") return setSecret(positional[0], ctx.env, project, await pipedInput(ctx));
  print(ctx, { secrets: listSecrets(ctx.env, project) });
  return 0;
};
