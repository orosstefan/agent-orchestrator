import { defineConfig } from "vitest/config";

// Integration tests start workerd and Docker containers, so they run apart from the unit tests.
export default defineConfig({
  test: { include: ["tests/integration/**/*.test.ts"], fileParallelism: false },
});
