// ctrl close: end an issue's run and close the issue, or keep it open.
import { closeRun } from "../close.ts";
import { UsageError, acting, print, type Handler } from "./shared.ts";

export const close: Handler = async (args, ctx) => {
  if (args.length < 2) throw new UsageError();
  const [project, issue, ...tail] = args;
  return acting(
    "close",
    { project, issue },
    async () => {
      const keepOpen = tail.length === 1 && tail[0] === "--keep-open";
      const force = tail.length === 1 && tail[0] === "--force";
      const expectedRunId = tail.length === 2 && tail[0] === "--run-id" ? tail[1] : undefined;
      if (tail.length && !keepOpen && !force && !expectedRunId) throw new UsageError(1);
      await closeRun(project, issue, ctx.env, { keepOpen, force, expectedRunId }, (result) =>
        print(ctx, result),
      );
      return 0;
    },
    ctx.env,
  );
};
