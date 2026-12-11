import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";
import { refuseWholeSuite } from "../../../vitest.gate.ts";

refuseWholeSuite();

export default defineConfig({
  // The workflow runs in-process; its base class comes from a stand-in for the Workers runtime.
  resolve: {
    alias: {
      "cloudflare:workers": fileURLToPath(
        new URL("./workflow/cloudflare-workers.ts", import.meta.url),
      ),
    },
  },
  test: {
    include: ["tests/*.test.ts", "tests/workflow/*.test.ts"],
    // A loaded machine is slow, not wrong: limits are for the worst case.
    testTimeout: 120_000,
    hookTimeout: 120_000,
  },
});
