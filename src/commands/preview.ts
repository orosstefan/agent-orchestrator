// ctrl preview serve: the gateway to the runs' previews.
import { servePreviews } from "../preview-gateway.ts";
import { UsageError, type Handler } from "./shared.ts";

export const preview: Handler = async (args, ctx) => {
  if (!(args.length === 1 && args[0] === "serve")) throw new UsageError();
  return servePreviews(ctx.env, (text) => ctx.stdout.write(text));
};
