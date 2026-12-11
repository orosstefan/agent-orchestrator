// ctrl projects: the projects and their workspaces, or a new project's Beads store.
import { addProject, listProjects } from "../projects.ts";
import { UsageError, parseOptions, print, type Handler } from "./shared.ts";

export const projects: Handler = async (args, ctx) => {
  if (args.length === 0) {
    print(ctx, listProjects(ctx.env));
    return 0;
  }
  if (args[0] !== "add") throw new UsageError();
  const { positional, options } = parseOptions(args.slice(1), ["prefix"]);
  if (positional.length !== 1 || !options.prefix) throw new UsageError(1);
  print(ctx, addProject(positional[0], options.prefix, ctx.env, ctx.cwd));
  return 0;
};
