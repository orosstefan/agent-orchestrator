import assert from "node:assert/strict";
import test from "node:test";
import { createTaskStore, parseTitle } from "../src/tasks.ts";

test("a new store has no tasks", () => {
  assert.deepEqual(createTaskStore().list(), []);
});

test("added tasks are listed in order", () => {
  const store = createTaskStore();
  store.add("Buy milk");
  store.add("Walk the dog");
  assert.deepEqual(
    store.list().map((task) => task.title),
    ["Buy milk", "Walk the dog"],
  );
});

test("empty and blank tasks are not added", () => {
  const store = createTaskStore();
  assert.equal(store.add(""), undefined);
  assert.equal(store.add("   "), undefined);
  assert.equal(store.add(42), undefined);
  assert.deepEqual(store.list(), []);
});

test("titles are trimmed", () => {
  assert.equal(parseTitle("  Water plants "), "Water plants");
});
