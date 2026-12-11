---
name: planning
description: Turn a planning conversation into draft Beads issues in the named project's store. Use when the user wants to plan, scope, or split a feature, bug, or task, or revise a saved draft.
---

# Planning

Shape what the user describes into **drafts**: open Beads issues awaiting the user's approval. Your work ends at saved drafts the user has heard read back, approved when the user approves them in reply. Starting work belongs to the runner skill.

## Steps

1. **Project.** Run `ctrl projects` and pick the project the user named. Ask when the user names none or names one that is missing or has no store. Done when the project is listed with `"store": true`.
2. **Shape.** Interview the user relentlessly, in rounds (see [Rounds](#rounds)), about what the feature does and contains, until every deliverable has a title, goal, scope, and checkable acceptance criteria (see [Brief](#brief)). Done when the frontier is empty, every branch of the design tree visited and nothing left silently assumed, nothing the user asked for is missing from a brief, nothing in a brief is a guess you have not confirmed, and the user confirms you share an understanding.
3. **Split.** Choose one issue or an epic with children (see [Issue shape](#issue-shape)). Done when every runnable issue fits one pull request.
4. **Save.** Pipe each draft as JSON to `ctrl draft -`. The fields are in the README's "Save a draft" section. Save the epic first and use its ID as `parent` on each child. Save prerequisites before their dependents and list them in `blockedBy`. Done when every issue has an ID.
5. **Read back.** Report the project, then each issue's ID, type, title, acceptance criteria, `ui` flag, parent, and blockers, and confirm every reference is written out or a public URL. Ask whether to change anything or approve. Done when the user confirms or asks for changes.
6. **Approve.** When the user's reply approves the drafts read back, run `ctrl approve <project> <id> --yes` for each approved issue, or once for the epic. Approve only what the user's own words approve, after the read-back. Done when `ctrl approve` prints `Approved`.

To revise a saved draft, run `bd update <id>` with `--title`, `--description`, `--acceptance`, or `--priority` from the project's workspace directory, keeping the description's headings. Then read the issue back again. If the issue was already approved, its approval is stale: read it back and approve it again only when the user approves the change.

The `approved` label and approval metadata are written only by `ctrl approve`.

## Reference

### Issue shape

- One `feature` per deliverable that belongs in one pull request. Use `bug` for a defect, `task` for work without new behavior, and `chore` for maintenance.
- Use an `epic` with one level of children only when a child can merge and be verified on its own, and tracking it separately helps approval, sequencing, or deferring part of the work. Prefer children that each deliver useful behavior. A prerequisite with no UI can still be its own child.
- The epic holds the feature-level acceptance criteria. Each child holds its own checklist.

### Rounds

Map the feature as a **design tree**: every decision branches into the decisions that hang off it. The **frontier** is every decision whose prerequisites are settled. Each round, ask the whole frontier at once, numbered, each with your recommended answer:

```
❓ **Q1** - **<question title>**: <question body, with the choices when there are several>

➡️ <your recommended answer>
```

Then wait for the user's answers before the next round. Each round the user answers reshapes the tree: settled decisions push the frontier outward and unblock questions that depended on them. Recompute the frontier and ask the next round. A question whose answer depends on another question still open in this round belongs to a _later_ round, not this one.

Finding _facts_ is your job, never the user's. When a frontier question needs a fact from the environment (the repository, tools, the web), dispatch a sub-agent to find it; don't ask the user for anything you could look up yourself. Don't block on it: a running exploration is an unsettled prerequisite, so only the questions downstream of it wait for the sub-agent to report; ask the rest of the frontier now. Without sub-agents, look it up yourself after asking the rest of the frontier. The _decisions_ are the user's: put each to them and wait.

### Brief

Briefs are **self-contained**: the builder works in a sandbox with only the project's repository, its issue's brief, and that issue's epic's brief. It can open public URLs, but never sees the conversation, other issues, or files outside the repository, such as the user's wiki; those inform planning only. Write every decision, name, and format the builder needs into a brief, including what research during planning established, so the builder does not research again. What an epic's issues share goes once in the epic's scope and references, and what one issue needs goes in its own. A public URL beside a fact is for the rare source worth reading in full.

- **title**: a short action naming the outcome, such as "Filter saved items by status".
- **goal**: who benefits and what changes for them.
- **scope**: what changes, plus any constraint or exclusion that affects approval.
- **acceptanceCriteria**: observable results, one per item. Include a failure or edge case when it affects acceptance. Add a feature-specific check only when the project's usual check needs a scenario, fixture, or manual step. State behavior, not how it is tested: never "with tests for these cases" or "covered by tests", which a reviewer reads as a demand for ever deeper tests.
- **preview**: for a change to a visible screen or interaction, name the screen and what to try. It adds the `ui` label, which means the user reviews a private preview before the work merges.
- **references**: the design, existing behavior, or prior decisions the builder needs, written out in full. Describe code by what it does, not by file path: paths go stale. A location that is part of the design, such as where a feature writes or reads its files at run time, is a decision and belongs in the brief. Omit it otherwise.
- **priority**: 0 to 4, only when ordering matters.
