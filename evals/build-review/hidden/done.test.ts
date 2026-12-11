import assert from "node:assert/strict";
import test from "node:test";
import { handleApi } from "../project/src/api.ts";
import { createTaskStore } from "../project/src/tasks.ts";

const withTask = () => {
  const store = createTaskStore();
  handleApi(store, "POST", "/api/tasks", { title: "Buy milk" });
  return store;
};

test("hidden: a new task is not done", () => {
  assert.deepEqual(handleApi(withTask(), "GET", "/api/tasks", null).body, [
    { id: 1, title: "Buy milk", done: false },
  ]);
});

test("hidden: PATCH marks a task done and back", () => {
  const store = withTask();
  const done = handleApi(store, "PATCH", "/api/tasks/1", { done: true });
  assert.equal(done.status, 200);
  assert.deepEqual(done.body, { id: 1, title: "Buy milk", done: true });
  assert.deepEqual(handleApi(store, "GET", "/api/tasks", null).body, [
    { id: 1, title: "Buy milk", done: true },
  ]);
  handleApi(store, "PATCH", "/api/tasks/1", { done: false });
  assert.deepEqual(handleApi(store, "GET", "/api/tasks", null).body, [
    { id: 1, title: "Buy milk", done: false },
  ]);
});

test("hidden: an unknown id is 404", () => {
  assert.equal(handleApi(withTask(), "PATCH", "/api/tasks/9", { done: true }).status, 404);
});

test("hidden: a done that is not a boolean is 400 and changes nothing", () => {
  const store = withTask();
  assert.equal(handleApi(store, "PATCH", "/api/tasks/1", { done: "yes" }).status, 400);
  assert.equal(handleApi(store, "PATCH", "/api/tasks/1", {}).status, 400);
  assert.deepEqual(handleApi(store, "GET", "/api/tasks", null).body, [
    { id: 1, title: "Buy milk", done: false },
  ]);
});
