# Planning skill evals

`evals.json` follows the skill-creator format. Run each prompt in a fresh Codex or Claude Code session started in the orchestrator checkout, with `todo-app` an empty disposable store in a project root of its own:

```sh
store="$(mktemp -d)/todo-app"
mkdir -p "$store" && (cd "$store" && git init -q && bd init --prefix todo --skip-hooks --skip-agents --quiet --non-interactive)
export OR_PROJECT_ROOTS="$(dirname "$store")"
```

Start each session from the orchestrator checkout with the prompt as its first message. Codex needs the store's directory added to its sandbox. Claude Code reaches the store through its allowed `ctrl` and `bd` commands, so it needs no added directory.

```sh
codex --sandbox workspace-write --add-dir "$(dirname "$store")" "<prompt>"
claude "<prompt>" --allowedTools "Bash(ctrl *)" --allowedTools "Bash(bd *)"
```

Grade the expectations against `bd list --all --json` and `bd show <id> --json` in the store, and against the session's final reply.
