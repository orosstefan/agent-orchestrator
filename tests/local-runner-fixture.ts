// Every seam of the runner fixture but the remote host, for tests that run on this machine only:
// a change to the remote host's fake does not rerun them.
import { herdr } from "./fixtures/herdr.ts";
import { hostTools } from "./fixtures/host-tools.ts";
import { orchestratorCheckout } from "./fixtures/orchestrator-checkout.ts";
import { projectStore } from "./fixtures/project-store.ts";
import { runner } from "./fixtures/runner.ts";
import { world, type Commands } from "./fixtures/world.ts";

export const localRunnerFixture = (commands: Commands = {}) =>
  herdr(hostTools(orchestratorCheckout(projectStore(runner(world(commands))))));
