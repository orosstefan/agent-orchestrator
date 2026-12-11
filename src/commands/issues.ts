// ctrl issues: the project's issues, with bd list --pretty.
import { runShown } from "../output.ts";
import { resolveProject } from "../projects.ts";
import { UsageError, type Handler } from "./shared.ts";

export const issues: Handler = async (args, ctx) => {
  const watch = args[1] === "--watch";
  if (!(args.length === 1 || (args.length === 2 && watch))) throw new UsageError();
  const project = resolveProject(args[0], ctx.env);
  return runShown("bd", ["list", "--pretty", ...(watch ? ["--watch"] : [])], {
    cwd: project.cwd,
    env: project.env,
    allowFailure: true,
  }).status;
};
