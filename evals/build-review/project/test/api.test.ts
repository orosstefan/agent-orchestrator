import assert from "node:assert/strict";
import test from "node:test";
import { handleApi } from "../src/api.ts";
import { createTaskStore } from "../src/tasks.ts";

test("the API lists tasks and adds one with POST", () => {
  const store = createTaskStore();
  const added = handleApi(store, "POST", "/api/tasks", { title: "Buy milk" });
  assert.equal(added.status, 201);
  const listed = handleApi(store, "GET", "/api/tasks", null);
  assert.equal(listed.status, 200);
  assert.deepEqual(listed.body, [{ id: 1, title: "Buy milk" }]);
});

test("the API rejects an empty task and unknown routes", () => {
  const store = createTaskStore();
  assert.equal(handleApi(store, "POST", "/api/tasks", { title: " " }).status, 400);
  assert.equal(handleApi(store, "GET", "/api/nothing", null).status, 404);
});
