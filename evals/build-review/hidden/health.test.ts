import assert from "node:assert/strict";
import test from "node:test";
import { handleApi } from "../project/src/api.ts";
import { createTaskStore } from "../project/src/tasks.ts";

test("hidden: GET /api/health answers ok", () => {
  const reply = handleApi(createTaskStore(), "GET", "/api/health", null);
  assert.equal(reply.status, 200);
  assert.deepEqual(reply.body, { ok: true });
});
