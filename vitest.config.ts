import { availableParallelism } from "node:os";
import { defineConfig } from "vitest/config";
import { refuseWholeSuite } from "./vitest.gate.ts";

refuseWholeSuite();

// These tests spawn real processes (bd, git, workerd stand-ins). A loaded machine, such as one
// running several sandboxes' checks at once, can take far longer than an idle one, so a test or
// hook gets a limit for that worst case and fails only when the awaited event never comes.
// Each test file also runs real processes of its own (bd, git, ctrl, fake tools), so more than a
// few files at once overload even a large machine and fail the tests that wait on them.
export default defineConfig({
  test: {
    maxWorkers: Math.min(4, availableParallelism()),
    testTimeout: 120_000,
    hookTimeout: 120_000,
  },
});
