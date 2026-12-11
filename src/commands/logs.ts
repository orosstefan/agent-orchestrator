// ctrl logs: an issue's run logs, one task's, or followed as they grow.
import { printLogs } from "../logs.ts";
import { isTraceable } from "../telemetry.ts";
import { UsageError, parseOptions, type Handler } from "./shared.ts";

export const logs: Handler = async (args, ctx) => {
  if (args.length < 2) throw new UsageError();
  const { positional, options } = parseOptions(args, ["run", "task"], ["follow"]);
  if (positional.length !== 2) throw new UsageError(1);
  const [project, issue] = positional;
  if (!isTraceable(project, issue))
    throw new Error(`${project}/${issue} is not a project and issue ID.`);
  if (options.run !== undefined && !/^[1-9][0-9]*$/.test(options.run))
    throw new Error(`--run takes a run number such as 1, not ${options.run}.`);
  await printLogs(
    project,
    issue,
    {
      run: options.run === undefined ? undefined : Number(options.run),
      task: options.task,
      follow: options.follow === "true",
    },
    ctx.env,
    (text) => ctx.stdout.write(text),
  );
  return 0;
};
