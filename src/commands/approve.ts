// ctrl approve: review an issue, or an epic with its children, and approve it.
import { planApproval, recordApproval } from "../approval.ts";
import { resolveProject } from "../projects.ts";
import { UsageError, acting, confirm, print, type Handler } from "./shared.ts";

export const approve: Handler = async (args, ctx) => {
  const [name, id, yes] = args;
  if (!(args.length === 2 || (args.length === 3 && yes === "--yes"))) throw new UsageError();
  const startMs = Date.now();
  return acting(
    "approve",
    { project: name, issue: id },
    async () => {
      const project = resolveProject(name, ctx.env);
      const { review, pending } = planApproval(project, id);
      print(ctx, review);
      if (pending.length === 0) {
        print(ctx, "\nAlready approved and unchanged.");
        return 0;
      }
      const count = pending.length === 1 ? "1 issue" : `${pending.length} issues`;
      const question = `\nApprove ${count} (${pending.map((issue) => issue.id).join(", ")})?`;
      if (yes === "--yes") print(ctx, `${question} yes (--yes)`);
      else if (!(await confirm(ctx, `${question} [y/N] `))) {
        print(ctx, "Not approved.");
        return 1;
      }
      recordApproval(project, pending, startMs);
      print(ctx, `Approved ${count}.`);
      return 0;
    },
    ctx.env,
  );
};
