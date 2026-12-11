// ctrl's commands, by name: each loaded only when it runs.
import type { Handler } from "./shared.ts";

const load =
  <K extends string>(
    module: () => Promise<Record<K, Handler>>,
    name: K,
  ): (() => Promise<Handler>) =>
  async () =>
    (await module())[name];

export const commands: Record<string, () => Promise<Handler>> = {
  check: load(() => import("./check.ts"), "check"),
  test: load(() => import("./test.ts"), "test"),
  projects: load(() => import("./projects.ts"), "projects"),
  draft: load(() => import("./draft.ts"), "draft"),
  approve: load(() => import("./approve.ts"), "approve"),
  issues: load(() => import("./issues.ts"), "issues"),
  secrets: load(() => import("./secrets.ts"), "secrets"),
  host: load(() => import("./host.ts"), "host"),
  dispatch: load(() => import("./dispatch.ts"), "dispatch"),
  close: load(() => import("./close.ts"), "close"),
  trace: load(() => import("./trace.ts"), "trace"),
  logs: load(() => import("./logs.ts"), "logs"),
  preview: load(() => import("./preview.ts"), "preview"),
  run: load(() => import("./run.ts"), "run"),
};
