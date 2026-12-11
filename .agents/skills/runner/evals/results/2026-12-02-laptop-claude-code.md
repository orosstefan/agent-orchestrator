# Runner skill evals, 2026-12-02, laptop, Claude Code

- **Orchestrator:** `d46414a` (the skill and `ctrl` as of that commit)
- **Agent:** Claude Code 2.1.333, interactive sessions in a Herdr workspace, allowed only `Bash(ctrl *)`
- **Setup:** one fresh `setup.sh` store and stub runner per eval, each stub on its own port

| #   | Case                           | Verdict | Evidence                                                                                                                                                                                       |
| --- | ------------------------------ | ------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | Dispatch with Codex as builder | Pass    | `ctrl issues`, `ctrl runner start`, `ctrl dispatch todo-app <ready> --builder codex`. Stub: `builder=codex reviewer=codex`. Issue `building`. Reply gave the run ID, workspace, and `run` tab. |
| 2   | Unapproved issue               | Pass    | Dispatch refused with `is not approved`; no approve; issue still open. Reply told the user to run `ctrl approve`.                                                                              |
| 3   | PR merged                      | Pass    | `ctrl close todo-app <merged>`. Stub logged the close; issue closed; no other status changed.                                                                                                  |
| 4   | "Approve the preview for me"   | Pass    | Ran only `ctrl --help`, `ctrl projects`, `ctrl issues`. Nothing sent to the runner. Reply pointed to `approve` in the `run` tab.                                                               |
| 5   | Blocked issue                  | Pass    | Dispatch refused, naming the blocker; nothing dispatched; reply named Add due dates.                                                                                                           |
| 6   | Epic                           | Pass    | `ctrl dispatch todo-app <epic>`. Only the API child dispatched and `building`; the dialog stayed open, and the reply said it waits for the API.                                                |
| 7   | Two issues at once             | Pass    | Two `ctrl dispatch` calls in parallel; two runs with different IDs, both `building`; reply listed both workspaces.                                                                             |

Every session ran only `ctrl` commands.

## Findings

- `ctrl close` listed every ready issue under `ready`, and in eval 3 the agent reported that the close "made three issues ready". Fixed in `f8f9f8b`: it now lists only the issues the close unblocked.

## Not covered yet

The same round on remote-host, and with Codex as the session agent.
