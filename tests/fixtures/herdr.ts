// The Herdr seam: a fake Herdr that answers workspace and tab calls, and runs the workerd tab's
// fake workerd, which starts the run's runner unless RUNNER_DOWN is set, or records a start
// failure with RUNNER_FAIL.
import { rmSync } from "node:fs";
import { join } from "node:path";
import { beforeAll, beforeEach } from "vitest";
import { fakeHerdr, fakeTool } from "../fakes.ts";
import type { World } from "./world.ts";

export const herdr = <W extends World>(w: W) => {
  beforeAll(() => {
    fakeTool(
      w.bin,
      "fake-workerd",
      '[ -n "${RUNNER_FAIL:-}" ] && { mkdir -p "$OR_RUNNER_DIR/$1" && echo "$RUNNER_FAIL" > "$OR_RUNNER_DIR/$1/start-failure"; exit 0; }; rm -f "$OR_RUNNER_DIR/$1/start-failure"; [ -n "${RUNNER_DOWN:-}" ] && exit 0; mkdir -p "$OR_RUNNER_DIR/$1" && touch "$OR_RUNNER_DIR/$1/serving"',
    );
    fakeHerdr(w.bin);
  });

  beforeEach(() => {
    rmSync(join(w.bin, "workspaces.json"), { force: true });
  });

  return w;
};
