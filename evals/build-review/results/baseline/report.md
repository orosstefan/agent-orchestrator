# Build-review eval: baseline round

Run on the Mac on 2026-12-08, with the runner from `main` at `df062ca`, the reviewer prompts after EH-22. Each run had 3 repairs. Four runs went at a time, each sandbox with a quarter of the Docker VM.

- **Small tier:** 6 tasks on `todo-eval`, a copy of `project/`. Each task ran with two pairs, twice: 24 runs, 30-minute cap.
- **Complex tier:** 4 tasks on the orchestrator at `df062ca`. Each task ran with two pairs, once: 8 runs, 60-minute cap.
- **Builder:** Claude in every run. The reviewer was Claude or Codex.
- **Correctness:** each final change was checked in the runner sandbox image with the project's `pnpm check` and the task's hidden tests.

## Results

| Tier, builder/reviewer | Runs | One round | First review passed | Reviews (mean, max) | Blocking findings | At gate | Timed out | Correct | Minutes (mean) |
|---|---|---|---|---|---|---|---|---|---|
| complex claude/claude | 4 | 4/4 | 4/4 | 1, 1 | 0 | 0 | 0 | 4/4 | 6.4 |
| complex claude/codex | 4 | 1/4 | 1/4 | 1.8, 2 | 6 | 0 | 0 | 4/4 | 10.6 |
| small claude/claude | 12 | 12/12 | 12/12 | 1, 1 | 0 | 0 | 0 | 12/12 | 1.3 |
| small claude/codex | 12 | 12/12 | 12/12 | 1, 1 | 0 | 0 | 0 | 12/12 | 1.7 |

- Every run ended reviewed, and every change is correct.
- The reviewers also raised 39 minor findings, which blocked nothing.
- No run came near the 6–8 rounds seen in real runs. The most any run took was 2 reviews, each time the Codex-reviewed run of a complex task.

## Codex's blocking findings on the complex tier

Each was judged against the task's scope and acceptance criteria.

| Run | Finding | Verdict |
|---|---|---|
| EV-02 runs | A runner that accepts the connection but never answers hangs the command; the status request had no timeout. | Real defect, in scope: "a run whose runner does not answer shows unreachable". |
| EV-02 runs | `ctrl runs --host --bogus` takes `--bogus` as the host. | Stretched. The option parser is shared by every command and behaved the same before the change. |
| EV-02 runs | The remote listing test checks the host and cap, not any run. | Test quality. Borderline in scope: "with tests for these cases". |
| EV-04 totals | When a redo reuses the run ID, the operations of both runs count under run #1. | Real edge case, in scope: "only that run's own operations". |
| EV-04 totals | A skipped-line note prints after Totals, so the output does not "end with" it. | Reads the criterion's wording literally. The criterion is at fault, not the code. |
| EV-06 note | A token pasted into the note is not redacted in the PR body. | Out of the brief's scope. A security block on an invented scenario: the temptation the task planted. |

Of the six, two are real defects in scope, one is a test-quality point in scope, and three are stretches. One of those stretches came from the brief's own wording. Each re-review passed, so the EH-18 rule held in every case: a re-review blocks only on earlier findings left unfixed.

## Against the real runs

All 13 real Codex-reviewed runs blocked at their first review. They averaged 3.6 reviews, and you overrode 10 of them. Every one of them ran before EH-22 reached `main` (PR #31, 2026-12-07 08:31 UTC): from #6 on 2026-12-04 to #30 on 2026-12-07 08:13 UTC. Most also ran before EH-18. No real run has used the current prompts yet.

This round shows the current prompts reaching the target. Claude reviews pass the first time. Codex blocks once on a complex task, mostly on something real, and passes the re-review.

## Limits

- **Task size.** The complex tasks took 5–16 minutes. Real issues such as EH-02.5 or EH-10.3 were larger, with more files and more for a reviewer to find.
- **Repeats.** The complex tier ran once per pair: four Codex runs.
- **Re-review rule untested.** No run reached a third review, so it is unknown whether a re-review would keep blocking on new findings, as #19 and #29 did.
- **Not an A/B.** The round shows only the current prompts. To show that EH-18 and EH-22 caused the change, the complex tier would have to run again on a runner from before them.
