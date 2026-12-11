#!/usr/bin/env bash
# Drafts the runner eval issues into a project's Beads store and approves them, so a runner
# eval starts from known, approved work. Run once per eval round, from the orchestrator checkout in
# the dev shell. Usage: apps/runner/evals/seed.sh [project]   (default: todo-app)
set -euo pipefail
project="${1:-todo-app}"
issues="$(dirname "$0")/issues.json"
declare -A ids=()
while read -r issue; do
  key="$(jq -r .key <<<"$issue")"
  # The draft brief, with blockedBy keys replaced by the IDs saved before it.
  draft="$(jq -c --arg project "$project" --argjson ids "$(for k in "${!ids[@]}"; do jq -n --arg k "$k" --arg v "${ids[$k]}" '{($k): $v}'; done | jq -s 'add // {}')" \
    'del(.key) | .project = $project | (if .blockedBy then .blockedBy |= map($ids[.]) else . end)' <<<"$issue")"
  id="$(ctrl draft - <<<"$draft" | jq -r .id)"
  ids[$key]="$id"
  printf 'y\n' | ctrl approve "$project" "$id" >/dev/null
  echo "$key $id $(jq -r .title <<<"$issue")"
done < <(jq -c '.issues[]' "$issues")
