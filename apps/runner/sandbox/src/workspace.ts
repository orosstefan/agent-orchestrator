// The sandbox's /workspace, which only or-sandbox and the or-* tools lay out. OR_WORKSPACE moves
// it, for tests on the host.
import { join } from "node:path";

export const workspace = (env: NodeJS.ProcessEnv = process.env) => {
  const root = env.OR_WORKSPACE || "/workspace";
  return {
    root,
    // The project's checkout, on the run's branch.
    repo: join(root, "repo"),
    // The person's answer resolve, left for the watch, which ends with it.
    // Present while a resolution holds the builder tab: no builder CLI runs then.
    holdBuilder: join(root, "resolving"),
    resolveRequest: join(root, "resolve-request"),
    // The PR's state as the Run object last read it from GitHub, for the watch.
    prState: join(root, "pr-state.json"),
    runs: join(root, "runs"),
    logs: join(root, "logs"),
    // A reviewer's separate checkout of a candidate.
    review: (name: string) => join(root, name),
    // or-agent adds a line for each turn the person typed in a role's tab.
    personTurns: (role: string) => join(root, "agents", role, "person-turns"),
    // One line per person turn, as in person-turns: the branch's commit when the turn started
    // (empty when the agent's start hook did not run) and when it ended.
    personTurnStarts: (role: string) => join(root, "agents", role, "person-turn-starts"),
    personTurnEnds: (role: string) => join(root, "agents", role, "person-turn-ends"),
    // The text of each of them, as JSON lines {at, text}, for the builder's tab.
    requests: join(root, "agents", "builder", "requests"),
  };
};

export type Workspace = ReturnType<typeof workspace>;
