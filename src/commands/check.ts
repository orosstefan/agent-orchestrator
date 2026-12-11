// ctrl check: the orchestrator's own check, of what changed, everything, or the integration suite.
import { runCheck } from "../check.ts";
import { orchestratorRoot } from "../host.ts";
import { UsageError, type Handler } from "./shared.ts";

const scopes = { undefined: "affected", "--all": "all", "--integration": "integration" } as const;

export const check: Handler = async (args, ctx) => {
  const scope = args.length <= 1 ? scopes[String(args[0]) as keyof typeof scopes] : undefined;
  if (!scope) throw new UsageError();
  return runCheck(scope, orchestratorRoot(ctx.env), ctx.env);
};
