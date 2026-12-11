// The secrets a command redacts beyond its environment: SOPS holds the runner's secrets and the
// projects' development keys, loaded before the command's first span or copied log is written.
// A project's short values, such as a port, are not worth hiding everywhere they appear.
import { runnerSecret } from "../runtime.ts";
import { allProjectSecrets } from "../secrets.ts";
import { noteSecret, setSecretSource } from "../telemetry.ts";
import type { Handler } from "./shared.ts";

export const loadSecrets =
  (handler: Handler): Handler =>
  (args, ctx) => {
    setSecretSource(() => {
      for (const name of ["GITHUB_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN", "CODEX_AUTH_JSON"]) {
        try {
          runnerSecret(name, ctx.env);
        } catch {
          // A secret that is not stored cannot leak.
        }
      }
      for (const [name, value] of allProjectSecrets(ctx.env)) {
        if (value.length >= 8) noteSecret(name, value);
      }
    });
    return handler(args, ctx);
  };
