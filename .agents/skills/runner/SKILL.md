---
name: runner
description: Run approved Beads issues through the orchestrator runner with ctrl. Use when the user wants to dispatch an issue to a host, stop or redo a run, or close an issue after its pull request merges.
---

# Runner

Run approved issues through the **runner**: a Workflow on workerd that builds, previews, checks, reviews, and opens a PR from a sandbox on this machine or a Herdr machine. Each run gets its own runner, sandbox, and Herdr workspace. You dispatch and close; the user approves issues and answers a run's **gates**.

Work only through `ctrl`. It reads Beads, starts sandboxes, and opens Herdr workspaces for you, and every command prints JSON or a one-line `ctrl:` error naming the fix. Leave `bd`, `herdr`, `docker`, `git`, and the runner's HTTP API to `ctrl`.

## Commands

| Command                                                                                                                                              | What it does                                                                                                                                                                                                  |
| ---------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ctrl projects`                                                                                                                                      | Lists the projects and their workspaces.                                                                                                                                                                      |
| `ctrl issues <project>`                                                                                                                              | Lists the project's issues with IDs, titles, and statuses.                                                                                                                                                    |
| `ctrl dispatch <project> <id> [--host <machine>] [--builder claude\|codex] [--reviewer claude\|codex] [--resolver claude\|codex] [--repairs <0-10>]` | Starts a run for an approved, ready issue and opens its Herdr workspace. For an epic, it dispatches each ready child and lists the others under `waiting` with the reason.                                    |
| `ctrl close <project> <id>`                                                                                                                          | Closes the issue in Beads and, if it was dispatched, removes its run's sandbox and closes its workspace. Lists issues that became ready under `ready`.                                                        |
| `ctrl close <project> <id> --keep-open`                                                                                                              | Stops the run, removes its sandbox and workspace, and reopens the issue; dispatching it again starts a new run. Use it only when the user asks to stop or redo a run.                                         |
| `ctrl close <project> <id> --force`                                                                                                                  | Closes a merged issue without verifying its merge, for a run whose runner cannot start. Use it only when the user confirms the PR merged and plain `ctrl close` failed.                                       |
| `ctrl run ask <run-id> <text> [--host <machine>]`                                                                                                    | Hands the run's builder a request for its open PR, such as resolving a conflict or a follow-up fix, as if the user typed it in the builder tab. Only at the PR prompt; it names the run's state when refused. |

Approval comes from the user: they run `ctrl approve`, or approve a read-back through the planning skill.

## Steps

1. **Issue.** Run `ctrl projects`, then `ctrl issues <project>`, and find each issue the user named. Done when every named issue has its ID and status.
2. **Dispatch.** Run `ctrl dispatch <project> <id>` for each issue the user asked for, including several at once; each run gets its own runner and sandbox. It waits for the run's runner to start, which can take minutes. Add `--host`, `--builder`, `--reviewer`, `--resolver`, or `--repairs` (repair turns per failed check and per blocking review, default 3) only when the user chose them; the defaults are this machine, Claude Code, Codex, and Claude Code for the resolver of conflicts with staging. Done when every dispatch printed its runs, or an error you report with the fix it names. An issue that is not approved, or changed since approval, waits for the user's approval.
3. **Report.** Give the run ID, host, and Herdr workspace name. The workspace name starts with the Beads issue ID. Point the user to the `run` tab for gates. For an epic, report each waiting child and the reason it is waiting.

## After the pull request merges

No run tab closes a run: once the PR merges, it prints the close command. When the user says a PR merged, run `ctrl close <project> <id>` from the Mac, wherever the run ran. The runner verifies the merge and checks for sandbox edits the PR does not have. If the runner cannot start, report the error; use `--force` only once the user confirms the PR merged. Done when the command prints `"closed": true`. Report the issues it lists under `ready`.

## Reference

### Gates

A run pauses for the user at a prompt, and its `run` tab shows the answers the prompt takes and says what `accept` and `abandon` would do:

- **UI preview.** The user asks for changes in the `builder` tab and answers `approve` once they are ready. The run tab prints a loopback viewer link and a Tailscale link when the host's gateway runs.
- **Conflict with staging.** The runner resolves it with the resolver agent, never the builder: at once after a publish, or, when the PR prompt offers `resolve` for a conflict that appeared while it is open, after the user answers `resolve`. The user still merges the PR. A resolution the review blocks ends at a decision gate whose `retry <guidance>` goes to the resolver.
- **Decision.** `retry <guidance>` sends that guidance to the builder. `accept`, when offered, advances past the check or review. `abandon` ends an unpublished run or returns to the previous PR revision.
- **Recovery.** Fix the reported problem and answer `retry`, with optional guidance, to repeat the failed operation in the same run. Retrying publication uses the same candidate commit.
- **Open PR.** The user asks the `builder` tab for more changes, or you ask with `ctrl run ask` when the user wants a change to the open PR made through the run; when such a turn ends with files changed, the runner takes them through the preview when applicable, the check, and review, and pushes them to the same PR. Once the PR merges, the run tab prints `ctrl close <project> <id>`; close it from the Mac when the user asks.

The user answers gates in the `run` tab; point them there with what they need to see.

### Runs

- To stop a run and leave the issue open, use `ctrl close <project> <id> --keep-open` when the user asks to stop or redo it.
- The runner runs the project's `package.json` scripts: `check` to verify, and `dev` for UI issues, which the builder starts in the run's sandbox and opens in the run's browser. A project whose `main` has no `package.json` yet starts without an install.
- A run starts from the project's `staging` branch as GitHub has it, fetched with the runner's token. All runner PRs target `staging`.
