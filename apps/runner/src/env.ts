import type { Job } from "@orchestrator/run-protocol";
import type { Run } from "./run.ts";

export type Env = {
  RUN: DurableObjectNamespace<Run>;
  RUN_WORKFLOW: Workflow<Job>;
  // From secrets.enc.env through `sops exec-env` and fromEnvironment bindings. Never on disk.
  CLAUDE_CODE_OAUTH_TOKEN: string;
  CODEX_AUTH_JSON: string;
  GITHUB_TOKEN: string;
  // The run's project's development keys, a JSON object, from its project-secrets file through
  // ctrl run serve; empty when it has none. Set in the sandbox for every command. Never on disk.
  PROJECT_ENV?: string;
  // The project's dev container's containerEnv, a JSON object, from ctrl run serve. Set in the
  // sandbox for every command, under the project's keys.
  DEV_ENV?: string;
  // The sandbox's CPU limit rounded down, from ctrl run serve; empty when it is not known.
  OR_CPUS?: string;
  // The device preview's address, https://<the host's MagicDNS name>:<port>, from ctrl run serve;
  // empty without a preview or when Tailscale was not running. OR_PREVIEW_URL in the sandbox.
  PREVIEW_URL?: string;
  // GitHub for the Run object, which alone holds the token: its git remotes (https://github.com)
  // and its REST API (https://api.github.com), or the integration tests' fake on the host.
  GITHUB_GIT: string;
  GITHUB_API: string;
};
