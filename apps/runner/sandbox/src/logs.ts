// `or-sandbox logs`: the run's logs as a tar of /workspace/logs/: the check and dev server logs
// (<tab>.log), each task's output (tasks/<name>.log), and each agent turn's session log
// (sessions/). Unlike the other verbs, it prints the tar, not JSON. The logs are as they are:
// ctrl redacts them on the host the run ran on.
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { fail } from "./command.ts";
import type { Workspace } from "./workspace.ts";

export const logsTar = (ws: Workspace): Buffer => {
  // A run that has logged nothing yet has an empty tar.
  const args = existsSync(ws.logs)
    ? ["-cf", "-", "-C", ws.logs, "."]
    : ["-cf", "-", "-T", "/dev/null"];
  const result = spawnSync("tar", args, { maxBuffer: 1024 * 1024 * 1024 });
  if (result.error) return fail(`tar could not start: ${result.error.message}`);
  // Status 1 is GNU tar's "a file changed as we read it", as a log still being written does:
  // the archive is complete.
  if (result.status !== 0 && result.status !== 1) {
    return fail(result.stderr.toString().trim() || `tar exited ${result.status}`);
  }
  return result.stdout;
};
