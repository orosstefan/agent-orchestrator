import assert from "node:assert/strict";
import test from "node:test";
import { handleApi } from "../project/src/api.ts";
import { createTaskStore } from "../project/src/tasks.ts";

test("hidden: an existing title is 409 and the list is unchanged", () => {
  const store = createTaskStore();
  handleApi(store, "POST", "/api/tasks", { title: "Buy milk" });
  assert.equal(handleApi(store, "POST", "/api/tasks", { title: "Buy milk" }).status, 409);
  assert.equal(handleApi(store, "POST", "/api/tasks", { title: "  Buy milk " }).status, 409);
  assert.deepEqual(handleApi(store, "GET", "/api/tasks", null).body, [
    { id: 1, title: "Buy milk" },
  ]);
});

test("hidden: a title that differs in case is added", () => {
  const store = createTaskStore();
  handleApi(store, "POST", "/api/tasks", { title: "Milk" });
  assert.equal(handleApi(store, "POST", "/api/tasks", { title: "milk" }).status, 201);
});

test("hidden: the store adds no duplicate", () => {
  const store = createTaskStore();
  store.add("Buy milk");
  assert.equal(store.add("Buy milk"), undefined);
  assert.equal(store.list().length, 1);
});
