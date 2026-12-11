import assert from "node:assert/strict";
import test from "node:test";
import { handleApi } from "../project/src/api.ts";
import { createTaskStore } from "../project/src/tasks.ts";

const withTasks = () => {
  const store = createTaskStore();
  handleApi(store, "POST", "/api/tasks", { title: "Buy milk" });
  handleApi(store, "POST", "/api/tasks", { title: "Walk the dog" });
  return store;
};

test("hidden: GET /api/tasks/:id answers the task", () => {
  const reply = handleApi(withTasks(), "GET", "/api/tasks/2", null);
  assert.equal(reply.status, 200);
  assert.deepEqual(reply.body, { id: 2, title: "Walk the dog" });
});

test("hidden: an unknown id is 404", () => {
  assert.equal(handleApi(withTasks(), "GET", "/api/tasks/9", null).status, 404);
});

test("hidden: an id that is not a positive whole number is 400", () => {
  for (const id of ["abc", "0", "-1", "1.5"]) {
    assert.equal(handleApi(withTasks(), "GET", `/api/tasks/${id}`, null).status, 400, id);
  }
});
