// ctrl trace: an issue's trace, with what its run recorded on another host and its live spans.
import type { Issue } from "../approval.ts";
import { localHost, resolveHost } from "../host.ts";
import { bd, resolveProject } from "../projects.ts";
import { pullPending, pullRunSpans } from "../remote-spans.ts";
import { isTraceable, readTrace } from "../telemetry.ts";
import { combineSpans, formatTrace, liveSpans } from "../trace.ts";
import { UsageError, print, type Handler } from "./shared.ts";

export const trace: Handler = async (args, ctx) => {
  if (args.length !== 2) throw new UsageError();
  const [projectName, issue] = args;
  // Reading a trace needs only its names, not the project's store.
  if (!isTraceable(projectName, issue))
    throw new Error(`${projectName}/${issue} is not a project and issue ID.`);
  // Bring in what the issue's run on another host recorded there.
  let title = "";
  let live: Awaited<ReturnType<typeof liveSpans>> = { spans: [] };
  try {
    const project = resolveProject(projectName, ctx.env);
    const [shown] = JSON.parse(bd(project, ["show", issue, "--json"])) as Issue[];
    title = shown?.title ?? "";
    const { run_id: runId, run_host: hostName } = shown?.metadata ?? {};
    if (typeof runId === "string" && typeof hostName === "string" && hostName !== localHost) {
      try {
        await pullRunSpans(ctx.env, resolveHost(hostName, ctx.env), projectName, issue, runId);
      } catch (error) {
        ctx.stderr.write(
          `ctrl: could not pull ${runId} from ${hostName}: ${(error as Error).message}\n`,
        );
      }
    }
    // The live run's spans, read through its runner.
    if (shown) live = await liveSpans(shown, ctx.env);
  } catch {
    // The store may lack the project or the issue; its trace still prints.
  }
  for (const note of await pullPending(ctx.env, projectName, issue)) {
    ctx.stderr.write(`ctrl: ${note}\n`);
  }
  const saved = readTrace(ctx.env, projectName, issue);
  const notes = live.note ? [live.note] : [];
  if (!saved && live.spans.length === 0) {
    print(ctx, [`No telemetry for ${issue} yet.`, ...notes].join("\n"));
    return 0;
  }
  // The draft span keeps the title, for an issue the store cannot show.
  title ||= String(
    saved?.spans.find((span) => span.name === "draft")?.attributes["or.issue.title"] ?? "",
  );
  const spans = {
    spans: combineSpans(saved?.spans ?? [], live.spans),
    skipped: saved?.skipped ?? 0,
  };
  print(ctx, formatTrace(issue, title, spans, notes));
  return 0;
};
