// ctrl test: a spec, or every spec that imports a source file, in whichever project holds it.
import { runTests } from "../check.ts";
import { orchestratorRoot } from "../host.ts";
import { UsageError, parseOptions, type Handler } from "./shared.ts";

export const test: Handler = async (args, ctx) => {
  if (!args.length) throw new UsageError();
  const { positional, options } = parseOptions(args, ["name"]);
  if (!positional.length) throw new UsageError(1);
  return runTests(positional, orchestratorRoot(ctx.env), ctx.cwd, ctx.env, options.name);
};
