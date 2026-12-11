import type { TaskStore } from "./tasks.ts";

export interface Reply {
  status: number;
  body: unknown;
}

/** Answers one request to the JSON API. `body` is the parsed JSON body, or null without one. */
export const handleApi = (store: TaskStore, method: string, path: string, body: unknown): Reply => {
  if (path === "/api/tasks" && method === "GET") return { status: 200, body: store.list() };
  if (path === "/api/tasks" && method === "POST") {
    const title = (body as { title?: unknown } | null)?.title;
    const task = store.add(title);
    return task
      ? { status: 201, body: task }
      : { status: 400, body: { error: "A task needs a title." } };
  }
  return { status: 404, body: { error: "Not found." } };
};
