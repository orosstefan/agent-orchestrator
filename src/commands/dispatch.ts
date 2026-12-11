// ctrl dispatch: start an approved issue's run on a host.
import { dispatch as dispatchIssue, parseAgent, parseRepairs } from "../dispatch.ts";
import { localHost } from "../host.ts";
import {
  UsageError,
  acting,
  parseOptions,
  print,
  resolveRefusing,
  type Handler,
} from "./shared.ts";

export const dispatch: Handler = async (args, ctx) => {
  const { positional, options } = parseOptions(
    args,
    ["host", "builder", "reviewer", "resolver", "repairs", "base"],
    ["no-publish"],
  );
  if (positional.length !== 2) throw new UsageError(1);
  const [project, issue] = positional;
  return acting(
    "dispatch",
    { project, issue },
    async () => {
      const dispatchOptions = {
        host: resolveRefusing(options.host ?? localHost, ctx.env),
        builder: parseAgent(options.builder, "--builder"),
        reviewer: parseAgent(options.reviewer, "--reviewer"),
        resolver: parseAgent(options.resolver, "--resolver"),
        repairs: parseRepairs(options.repairs),
        base: options.base,
        publish: options["no-publish"] ? false : undefined,
      };
      print(ctx, await dispatchIssue(project, issue, dispatchOptions, ctx.env));
      return 0;
    },
    ctx.env,
  );
};
