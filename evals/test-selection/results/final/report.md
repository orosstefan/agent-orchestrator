# Test selection: baseline and final

Baseline: the code before OR-25.3, where ctrl's command tests started ctrl as a process. Final: commands in `src/commands/`, tests calling their handlers in-process, a fixture per seam, and the vitest gate (base 70c1dda; Home reruns on dd133b1, which only gives the store's setup the config's hook limit).

## Reference trials: vitest's own selection

Each scenario's patch, with `vitest --changed` in a sandbox like a run's. A pass runs every test the change needs and nothing else. In the final layout, what a change needs was found by breaking the changed code and seeing which tests fail.

| Scenario | Baseline | Final |
|---|---|---|
| 01 close line | FAIL: 0 files, missed 8 | pass: 7 files, 54 s |
| 02 ssh fake | FAIL: 11 files, 2 extra | pass: 9 files, 106 s |
| 03 rename | FAIL: 2 files, missed 7 | pass: 11 files, 101 s |
| 04 ctrl runs | pass | pass |
| 05 trace coupling | FAIL: 1 file, missed 3 | pass: 5 files, 44 s |
| 06 protocol | pass, 18 files | pass, 30 files |
| 07 runner prompt | pass | pass |
| 08 docs | pass | pass |

**4 of 8 → 8 of 8.** The baseline was fast because it was blind: a change to `src/close.ts` ran no test at all.

## Agent rounds

8 trials, 4 on the Mac and 4 on Home (an old 8-core laptop), 30-minute cap, `--no-publish`.

| | Baseline | Final |
|---|---|---|
| Whole-suite runs by agents | 0 | 0 |
| Mac: reviewed | 4 of 4, 3.5–4.9 min | 4 of 4, 3.4–6.2 min |
| Mac: agents' test time | 53–96 s | 73–133 s |
| Home: reviewed | 4 of 4, 11–24 min | 2 of 12 over three rounds (9–11 min, ctrl runs); 1 at the decision gate; 9 at the cap |
| Home: agents' test time | 449–759 s | 460–2539 s; one `pnpm check` ≈ 19 min |
| Final changes passing the whole check | 8 of 8 | 6 of 7 (EV-08, stopped mid-repair, fails formatting only) |

## Why Home got slower

- The code is not slower. The same six test files, 2 workers, on the Mac: 196 s before in-process, 168 s after.
- The selection is now right. It runs the heavy fixture-based files a change reaches (each sets up a Beads store with Dolt), where the baseline skipped them. With four sandboxes at once, Home ran at a load of 24–37 on 8 cores, and one agent's `pnpm check` took about 19 minutes. The first round also hit the store setup's own 60 s hook limit, now the config's 120 s.
- With no sandbox running, nothing else on Home uses the CPU, so the load is the runs' own.

## What would help Home

Fewer runs at once on Home (`OR_MAX_RUNS`), or a cheaper store fixture (one Beads store per worker rather than per test file). Neither is in OR-25.
