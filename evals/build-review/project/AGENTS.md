# Todo

A small todo app: plain TypeScript that Node runs directly, with no runtime dependencies.

- `src/tasks.ts` keeps the tasks in memory, `src/api.ts` answers the JSON API, `src/page.ts` renders the page, and `src/server.ts` serves both.
- `pnpm check` type-checks and runs the tests in `test/` with Node's test runner. Run it before you finish.
- `pnpm dev` serves the app on the port in `PORT`, 3000 by default.
- Add no dependencies.
