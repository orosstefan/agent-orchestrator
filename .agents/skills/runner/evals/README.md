# Runner skill evals

`evals.json` follows the skill-creator format. Each eval runs against a disposable todo-app and stub runners, so no sandbox or agent starts. From the orchestrator checkout, in the Nix shell:

```sh
.agents/skills/runner/evals/setup.sh    # prints the exports and the stub log
```

The placeholders in the expectations, such as `<ready>` and `<api>`, are the issue IDs it prints. Run the printed `export` in the shell that starts the agent. With `CTRL_RUNNER_SERVE` set, each dispatch's `workerd` tab starts a stub runner on the run's socket instead of workerd. The stub log is the runners' side of the grade. Start each eval in a fresh session from the orchestrator checkout, with its prompt as the first message:

```sh
claude "<prompt>" --allowedTools "Bash(ctrl *)"
```

Run setup again before each eval. The agent works only through `ctrl`, so only `ctrl` is allowed. Grade the expectations against the session's commands and final reply, the stub runner's log, and the issues in the store (`ctrl issues todo-app`). Close any Herdr workspace a dispatch opened.

Record each round in `results/<date>-<host>-<agent>.md`: the orchestrator commit, the agent and its version, a verdict with evidence per case, and the findings with the commits that fixed them.
