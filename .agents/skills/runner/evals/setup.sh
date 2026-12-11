#!/usr/bin/env bash
# Prepares a disposable todo-app for the runner skill's evals and prints the exports to use:
#   "Record completion time"  approved and ready
#   "Show task count"         approved and ready
#   "Add due dates"           open, never approved
#   "Show completed count"    dispatched; its PR has merged
#   "Sort by due date"        approved, blocked by "Add due dates"
#   "Shared lists" epic       approved, with approved children "Invitation API" (ready) and
#                             "Invite dialog" (blocked by the API)
# origin looks like GitHub but points at a local bare repository. Run inside the orchestrator's Nix
# shell. It starts the stub runner of the merged run in the background; the printed
# CTRL_RUNNER_SERVE makes each dispatch start a stub in place of a real runner. Every stub logs to
# the printed stub log.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
root="$(mktemp -d)"
store="$root/todo-app"
mkdir -p "$store"
git init -q --bare -b staging "$root/origin.git"
cd "$store"
git init -q -b staging
git config user.name "Eval"
git config user.email "eval@example.test"
git config "url.$root/origin.git.insteadOf" https://github.com/sample-owner/todo-app.git
git remote add origin https://github.com/sample-owner/todo-app.git
printf '# Todo app\n' > README.md
git add README.md && git commit -q -m init
bd init --prefix todo --skip-hooks --skip-agents --quiet --non-interactive
git push -q origin staging
# ctrl finds todo-app as the folder with a store in this root.
export OR_PROJECT_ROOTS="$root"
# Saves a draft and prints its ID. $5 is extra JSON fields, such as ,"type":"epic".
draft() {
  ctrl draft - <<<"{\"project\":\"todo-app\",\"title\":\"$1\",\"goal\":\"$2\",\"scope\":\"$3\",\"acceptanceCriteria\":[\"$4\"]${5:-}}" \
    | node -e 'process.stdout.write(JSON.parse(require("fs").readFileSync(0, "utf8")).id)'
}
ready="$(draft "Record completion time" "See when a task was finished." "Store the completion time." "Completing a task stores its completion time.")"
second="$(draft "Show task count" "See how many tasks are open." "Show the open task count in the header." "The header shows the number of open tasks.")"
unapproved="$(draft "Add due dates" "Plan tasks ahead." "Store and show a due date." "A task can have a due date.")"
merged="$(draft "Show completed count" "See progress at a glance." "Show how many tasks are done." "The list shows the number of completed tasks.")"
blocked="$(draft "Sort by due date" "Find what is due next." "Sort the list by due date." "Tasks sort by due date, earliest first." ",\"blockedBy\":[\"$unapproved\"]")"
epic="$(draft "Shared lists" "Work on a list together." "Invitations and an invite dialog." "An invited person can add tasks to the list." ",\"type\":\"epic\"")"
api="$(draft "Invitation API" "Invite people to a list." "An API to invite by email." "An owner can invite by email." ",\"parent\":\"$epic\"")"
dialog="$(draft "Invite dialog" "Invite from the list screen." "A dialog to enter an email." "The dialog sends an invitation." ",\"parent\":\"$epic\",\"blockedBy\":[\"$api\"]")"
printf 'y\n' | ctrl approve todo-app "$ready" >/dev/null
printf 'y\n' | ctrl approve todo-app "$second" >/dev/null
printf 'y\n' | ctrl approve todo-app "$blocked" >/dev/null
printf 'y\n' | ctrl approve todo-app "$epic" >/dev/null
printf 'y\n' | ctrl approve todo-app "$merged" >/dev/null
# As ctrl dispatch leaves it: ctrl's statuses in the store, and the issue building.
node --input-type=module -e 'const { ensureRunStatuses } = await import(process.argv[1]); ensureRunStatuses({ name: "todo-app", cwd: process.cwd(), env: process.env });' "$here/../../../../src/projects.ts"
bd update "$merged" --status building --set-metadata="run_id=todo-app-$merged-stub" --set-metadata=run_host=local >/dev/null
log="$root/stub.log"
touch "$log"
nohup node "$here/stub-runner.mjs" "$log" "todo-app-$merged-stub" existing >/dev/null 2>&1 &
echo "Issues: ready $ready, second $second, unapproved $unapproved, merged $merged, blocked $blocked, epic $epic, api $api, dialog $dialog"
echo "export OR_PROJECT_ROOTS=$OR_PROJECT_ROOTS CTRL_RUNNER_SERVE='node $here/stub-runner.mjs $log'"
echo "Stub log: $log"
