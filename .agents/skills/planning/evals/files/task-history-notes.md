# Task history: decisions

Notes from planning task history for todo-app. Everything here is decided.

## Shared

- Every change to a task (created, renamed, completed, reopened, deleted) is stored as an event in a new `task_events` table: `id`, `task_id`, `kind`, `at`, and `detail` (JSON, the changed fields' old and new values).
- Times are ISO 8601 strings in UTC, such as `2026-12-04T09:30:00Z`, everywhere: storage, API, and tests.
- Events are never edited or deleted, even when their task is deleted.

## History API

- `GET /tasks/:id/history` returns `{ "events": [...] }`, newest first, at most 100.
- An unknown task ID returns 404 with `{ "error": "task not found" }`. A deleted task still returns its history.

## History panel

- The task details screen gets a "History" section under the description, listing each event as "<kind> · <relative time>", with the exact UTC time on hover.
- An empty history shows "No changes yet".
