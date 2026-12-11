// ctrl draft: save one draft in its project's Beads store.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { saveDraft } from "../planning.ts";
import { UsageError, acting, print, readInput, type Handler } from "./shared.ts";

export const draft: Handler = async (args, ctx) => {
  if (args.length !== 1) throw new UsageError();
  return acting(
    "draft",
    undefined,
    async () => {
      const input =
        args[0] === "-" ? await readInput(ctx) : readFileSync(resolve(ctx.cwd, args[0]), "utf8");
      print(ctx, saveDraft(input, ctx.env));
      return 0;
    },
    ctx.env,
  );
};
