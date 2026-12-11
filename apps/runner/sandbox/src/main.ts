// or-sandbox <verb> [--name value…]: the runner's tool inside the sandbox. The Run object calls
// it through the container's exec. Each verb prints one JSON object on success; on failure it
// exits 1 with the message for the person on stderr. It owns the layout of /workspace.
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { Failure, fail, run } from "./command.ts";
import { logsTar } from "./logs.ts";
import { bringIn, contained, moved, packSince, status, writePrState } from "./branch.ts";
import {
  checkout,
  commit,
  head,
  markers,
  restore,
  reviewCheckout,
  settle,
  verify,
} from "./repo.ts";
import { builderBusy, startCommand, startTurn, taskState, type Agent } from "./task.ts";
import { readRequests } from "./requests.ts";
import type { Asked, PersonTurns, PrState, Requests } from "./results.ts";
import { watch } from "./watch.ts";
import { workspace } from "./workspace.ts";

const usage = `Usage: or-sandbox <verb> [--name value…]
  checkout --branch <name> --base <commit> --git-name <name> --git-email <email>
                                             the base pack on stdin
  commit [--agent claude|codex]              the message on stdin; the agent's trailer ends it
  verify --commit <candidate>
  settle --commit <candidate> --name <stash message>
  restore --commit <published>
  review-checkout --name <folder> --commit <candidate>
  head                                       the commit the branch is at
  status                                     the commit and the uncommitted changes
  moved --from <commit> [--published <commit>]
                                             the commits added since <commit>, and those not in
                                             <published>
  contained --commit <commit>                which commits on stdin are in <commit>
  pack --base <commit> --commit <commit>     a git pack of <commit>'s objects since <base>
  bring-in --tip <commit>                    staging's pack on stdin, merged without committing
  pr-state                                   the PR's state as JSON on stdin, for the watch;
                                             nothing on stdin clears it
  watch --commit <published> [--conflicting] [--turns <n>]
                                             waits until the person's edits, the merge, a
                                             conflict with staging (unless --conflicting), or the
                                             person's resolve
  markers                                    the conflicted files on stdin that still hold markers
  turns                                      how many turns the person typed in the builder tab
  request-resolve                            the person's resolve, for the watch
  hold-builder | release-builder             stop the builder's CLI for a resolution, and let the
                                             tab start it again after
  requests                                   what the person typed in the builder tab
  ask --name <turn> --agent claude|codex     a request for the builder from the person, on stdin,
                                             queued as a turn of the builder's session; {busy}
                                             while the builder is in a turn
  logs                                       a tar of /workspace/logs/ on stdout, not JSON
  task start --name <task> --log <tab> --title <title> [--cwd <dir>]
                                             the command on stdin; the checkout by default
  task start --name <task> --log <role> --title <title> [--cwd <dir>] --agent claude|codex
             [--fresh] [--verdict]           the prompt on stdin; OR_AGENT_LOGIN the agent's login
  task result --name <task>`;

// --name value pairs: every one in `names` required, every one in `optional` allowed; and
// --flag switches, set to "true".
const options = (
  args: string[],
  names: string[],
  optional: string[] = [],
  flags: string[] = [],
) => {
  const values: Record<string, string> = {};
  for (let i = 0; i < args.length; i += 2) {
    const name = args[i]?.replace(/^--/, "");
    if (!args[i]?.startsWith("--")) fail(usage);
    if (flags.includes(name)) {
      values[name] = "true";
      i -= 1;
      continue;
    }
    const known = names.includes(name) || optional.includes(name);
    if (!known || args[i + 1] === undefined) fail(usage);
    values[name] = args[i + 1];
  }
  for (const name of names) if (values[name] === undefined) fail(usage);
  return values;
};

const stdin = () => readFileSync(0);

export const main = (args: string[], env = process.env): unknown => {
  const ws = workspace(env);
  const [verb, ...rest] = args;
  switch (verb) {
    case "checkout": {
      const opts = options(rest, ["branch", "base", "git-name", "git-email"]);
      return checkout(ws, stdin(), opts.branch, opts.base, {
        name: opts["git-name"],
        email: opts["git-email"],
      });
    }
    case "commit":
      return commit(ws, stdin().toString("utf8"), options(rest, [], ["agent"]).agent);
    case "verify":
      return verify(ws, options(rest, ["commit"]).commit);
    case "settle": {
      const { commit: candidate, name } = options(rest, ["commit", "name"]);
      return settle(ws, candidate, name);
    }
    case "restore":
      return restore(ws, options(rest, ["commit"]).commit);
    case "review-checkout": {
      const { name, commit: candidate } = options(rest, ["name", "commit"]);
      return reviewCheckout(ws, name, candidate);
    }
    case "head":
      options(rest, []);
      return head(ws);
    case "status":
      options(rest, []);
      return status(ws);
    case "moved": {
      const target = options(rest, ["from"], ["published"]);
      return moved(ws, target.from, target.published);
    }
    case "contained":
      return contained(
        ws,
        options(rest, ["commit"]).commit,
        stdin().toString("utf8").split("\n").filter(Boolean),
      );
    case "pack": {
      const target = options(rest, ["base", "commit"]);
      return packSince(ws, target.base, target.commit);
    }
    case "bring-in":
      return bringIn(ws, options(rest, ["tip"]).tip, stdin());
    case "pr-state":
      options(rest, []);
      writePrState(ws, JSON.parse(stdin().toString("utf8") || "null") as PrState | null);
      return {};
    case "watch": {
      const target = options(rest, ["commit"], ["turns"], ["conflicting"]);
      return watch(
        ws,
        target.commit,
        Number(env.OR_WATCH_TICK_MS) || 2000,
        !!target.conflicting,
        target.turns === undefined ? undefined : Number(target.turns),
      );
    }
    case "markers":
      options(rest, []);
      return markers(ws, stdin().toString("utf8").split("\n").filter(Boolean));
    case "turns": {
      options(rest, []);
      const lines = existsSync(ws.personTurns("builder"))
        ? readFileSync(ws.personTurns("builder"), "utf8").split("\n").filter(Boolean)
        : [];
      return { count: lines.length } satisfies PersonTurns;
    }
    case "hold-builder":
      options(rest, []);
      // The mark first, so the tab does not start the CLI again; then the CLI stops.
      writeFileSync(ws.holdBuilder, "");
      run("or-agent", ["end", "builder"]);
      return {};
    case "release-builder":
      options(rest, []);
      rmSync(ws.holdBuilder, { force: true });
      return {};
    case "request-resolve":
      options(rest, []);
      writeFileSync(ws.resolveRequest, "");
      return {};
    case "requests":
      options(rest, []);
      return { requests: readRequests(ws) } satisfies Requests;
    case "logs":
      options(rest, []);
      return logsTar(ws);
    case "ask": {
      const spec = options(rest, ["name", "agent"]);
      if (spec.agent !== "claude" && spec.agent !== "codex") return fail(usage);
      const busy = builderBusy(ws);
      if (busy) return { busy } satisfies Asked;
      const turn = {
        name: spec.name,
        log: "builder",
        title: "Request from ctrl run ask",
        cwd: ws.repo,
        agent: spec.agent as Agent,
        fresh: false,
        verdict: false,
        person: true,
      };
      startTurn(
        ws,
        turn,
        stdin().toString("utf8"),
        env.OR_AGENT_LOGIN,
        env.NX_BASE,
        env.OR_AGENT_ENV,
      );
      return { asked: spec.name } satisfies Asked;
    }
    case "task": {
      const [action, ...more] = rest;
      if (action === "result") return taskState(ws, options(more, ["name"]).name);
      if (action !== "start") return fail(usage);
      const spec = options(more, ["name", "log", "title"], ["cwd", "agent"], ["fresh", "verdict"]);
      const task = { name: spec.name, log: spec.log, title: spec.title, cwd: spec.cwd ?? ws.repo };
      const input = stdin().toString("utf8");
      if (!spec.agent) return startCommand(ws, task, input);
      if (spec.agent !== "claude" && spec.agent !== "codex") return fail(usage);
      const turn = {
        ...task,
        agent: spec.agent as Agent,
        fresh: !!spec.fresh,
        verdict: !!spec.verdict,
      };
      return startTurn(ws, turn, input, env.OR_AGENT_LOGIN, env.NX_BASE, env.OR_AGENT_ENV);
    }
    default:
      return fail(usage);
  }
};

if (import.meta.main) {
  try {
    const result = await main(process.argv.slice(2));
    process.stdout.write(Buffer.isBuffer(result) ? result : `${JSON.stringify(result)}\n`);
  } catch (error) {
    process.stderr.write(`${(error as Error).message}\n`);
    process.exitCode = error instanceof Failure ? 1 : 2;
  }
}
