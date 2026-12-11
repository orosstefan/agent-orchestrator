import type { Task } from "./tasks.ts";

const escape = (text: string) => text.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);

/** The app's one page: the task list and a form that adds a task. */
export const renderPage = (tasks: Task[]): string => {
  const items = tasks.map((task) => `      <li>${escape(task.title)}</li>`).join("\n");
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <title>Todo</title>
  </head>
  <body>
    <h1>Tasks</h1>
    <ul>
${items}
    </ul>
    <form method="post" action="/tasks">
      <input name="title" aria-label="New task" />
      <button>Add</button>
    </form>
  </body>
</html>
`;
};
