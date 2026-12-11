// The whole world the runner commands' tests run ctrl in, every seam together: real bd and git,
// with a project whose origin looks like GitHub but is a local bare repository; a fake runner API
// on each run's socket; and fake Herdr, ssh, docker, nix, and sops on PATH. Each test file calls
// runnerFixture() once and gets its own folders and Beads store, so the files run in parallel.
// A test file that needs fewer seams composes them from fixtures/ itself.
import { herdr } from "./fixtures/herdr.ts";
import { hostTools } from "./fixtures/host-tools.ts";
import { orchestratorCheckout } from "./fixtures/orchestrator-checkout.ts";
import { projectStore } from "./fixtures/project-store.ts";
import { remoteHost } from "./fixtures/remote-host.ts";
import { runner } from "./fixtures/runner.ts";
import { world, type Commands } from "./fixtures/world.ts";

export const runnerFixture = (commands: Commands = {}) =>
  herdr(remoteHost(hostTools(orchestratorCheckout(projectStore(runner(world(commands)))))));
