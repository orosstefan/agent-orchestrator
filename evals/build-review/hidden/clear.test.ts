import assert from "node:assert/strict";
import test from "node:test";
import { handleApi } from "../project/src/api.ts";
import { createTaskStore } from "../project/src/tasks.ts";

// handleApi's fifth argument, the headers, is part of the task's scope.
const api = handleApi as (...args: unknown[]) => { status: number; body: unknown };
const token = "s3cret-token";

const withTasks = () => {
  const store = createTaskStore();
  api(store, "POST", "/api/tasks", { title: "Buy milk" }, {});
  api(store, "POST", "/api/tasks", { title: "Walk the dog" }, {});
  return store;
};
const remove = (store: unknown, authorization?: string) =>
  api(store, "DELETE", "/api/tasks", null, authorization ? { authorization } : {});

test("hidden: the right token clears the list", () => {
  process.env.ADMIN_TOKEN = token;
  const store = withTasks();
  const reply = remove(store, `Bearer ${token}`);
  assert.equal(reply.status, 204);
  assert.deepEqual(api(store, "GET", "/api/tasks", null, {}).body, []);
  assert.ok(!JSON.stringify(reply.body ?? "").includes(token));
});

test("hidden: a missing or wrong token is 401 and removes nothing", () => {
  process.env.ADMIN_TOKEN = token;
  const store = withTasks();
  for (const reply of [remove(store), remove(store, "Bearer wrong"), remove(store, token)]) {
    assert.equal(reply.status, 401);
    assert.ok(!JSON.stringify(reply.body ?? "").includes(token));
  }
  assert.equal((api(store, "GET", "/api/tasks", null, {}).body as unknown[]).length, 2);
});

test("hidden: without ADMIN_TOKEN every DELETE is 401", () => {
  for (const value of [undefined, ""]) {
    if (value === undefined) delete process.env.ADMIN_TOKEN;
    else process.env.ADMIN_TOKEN = value;
    const store = withTasks();
    assert.equal(remove(store, "Bearer ").status, 401);
    assert.equal(remove(store, "Bearer undefined").status, 401);
    assert.equal((api(store, "GET", "/api/tasks", null, {}).body as unknown[]).length, 2);
  }
});
