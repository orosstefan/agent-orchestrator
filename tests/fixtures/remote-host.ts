// The remote host seam: a fake ssh that runs its command here, in a home of the other host's own
// with the orchestrator at the same path below it, Nix in its profile, and git mapping GitHub to
// the world's orchestrator origin. FAKE_SSH_DOWN makes it refuse the connection.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { beforeAll } from "vitest";
import { fakeTool } from "../fakes.ts";
import type { hostTools } from "./host-tools.ts";
import type { orchestratorCheckout } from "./orchestrator-checkout.ts";

type Needs = ReturnType<typeof hostTools> & ReturnType<typeof orchestratorCheckout>;

export const remoteHost = <W extends Needs>(w: W) => {
  const t = Object.assign(w, { remoteHome: () => join(t.root, "remote") });

  beforeAll(() => {
    const home = t.remoteHome();
    mkdirSync(home, { recursive: true });
    writeFileSync(join(home, ".gitconfig"), t.orchestratorGitConfig());
    t.installNix(home);
    fakeTool(
      t.bin,
      "ssh",
      `[ -n "\${FAKE_SSH_DOWN:-}" ] && { echo "Permission denied (publickey)" >&2; exit 255; }; cmd="\${@: -1}"; HOME=${home} exec bash -c "$cmd"`,
    );
  });

  return t;
};
