import { defineConfig } from "vitest/config";
import { refuseWholeSuite } from "../../vitest.gate.ts";

// In a run's sandbox, the whole suite is refused: see vitest.gate.ts.
refuseWholeSuite();

export default defineConfig({});
