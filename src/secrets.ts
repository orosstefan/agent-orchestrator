// `ctrl secrets`: the runner's secrets in this machine's <runner dir>/secrets.enc.env, and each
// project's development keys in <runner dir>/project-secrets/<project>.enc.env. `--host` runs the
// same command on another machine. ctrl's own PATH has sops and age, in the dev shell and in a
// run's runtime alike, so the script runs directly.
import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { isReservedEnvName } from "@orchestrator/run-protocol";
import { runShown } from "./output.ts";
import { run } from "./process.ts";
import { runnerDirFor, secretsFileFor } from "./run-host.ts";

const secretName = /^[A-Z][A-Z0-9_]*$/;
const projectName = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

// sops on macOS looks for the age key in ~/Library/Application Support unless told; the runner's
// key lives at the same path on every machine.
const withKey = (env: NodeJS.ProcessEnv) => ({
  ...env,
  SOPS_AGE_KEY_FILE:
    env.SOPS_AGE_KEY_FILE?.trim() ||
    join(env.HOME?.trim() || homedir(), ".config/sops/age/keys.txt"),
});

// The folder of the projects' development keys on this machine, next to the runner's secrets.
const projectSecretsDir = (env: NodeJS.ProcessEnv) =>
  join(runnerDirFor(env.HOME?.trim() || homedir(), env), "project-secrets");

// One project's file of development keys on this machine.
export const projectSecretsFile = (project: string, env: NodeJS.ProcessEnv) => {
  if (!projectName.test(project)) throw new Error(`Not a project name: ${project}`);
  return join(projectSecretsDir(env), `${project}.enc.env`);
};

// The script ships with ctrl's own code, in a checkout and in a runtime package alike.
export const setSecretScript = fileURLToPath(new URL("../scripts/set-secret.sh", import.meta.url));

// A project key never takes a name the runner uses for its own secrets or settings.
const checkName = (name: string, project?: string) => {
  if (!secretName.test(name)) throw new Error("The secret name must look like API_TOKEN.");
  if (project && isReservedEnvName(name)) {
    throw new Error(
      `${name} is the runner's own: a project's key cannot use it, or a name starting with OR_.`,
    );
  }
  if (project && !projectName.test(project)) throw new Error(`Not a project name: ${project}`);
};

// Stores one runner secret, or with `project` one of that project's development keys. The value
// comes from a hidden prompt on this terminal, or from stdin when it is piped. Returns the exit
// status. `input`, when given, is the stdin of a command that does not run on this terminal.
export const setSecret = (
  name: string,
  env: NodeJS.ProcessEnv,
  project?: string,
  input?: string,
) => {
  checkName(name, project);
  return runShown("bash", [setSecretScript, name, ...(project ? [project] : [])], {
    env: withKey(env),
    input,
    allowFailure: true,
    what: `Setting ${name}`,
  }).status;
};

// Stores one runner secret from a value ctrl holds, such as a refreshed login.
export const saveSecret = (name: string, value: string, env: NodeJS.ProcessEnv) =>
  run("bash", [setSecretScript, name], {
    env: withKey(env),
    input: value,
    allowFailure: true,
  });

const decrypt = (file: string, env: NodeJS.ProcessEnv) =>
  JSON.parse(
    run("sops", ["decrypt", "--input-type", "dotenv", "--output-type", "json", file], {
      env: withKey(env),
      what: `Decrypting ${file}`,
    }).stdout,
  ) as Record<string, string>;

// The names stored, never the values: the runner's, or with `project` that project's. A project
// with no keys has none.
export const listSecrets = (env: NodeJS.ProcessEnv, project?: string) => {
  if (project) {
    const file = projectSecretsFile(project, env);
    return existsSync(file)
      ? Object.keys(decrypt(file, env)).filter((n) => secretName.test(n))
      : [];
  }
  const file = secretsFileFor(env.HOME?.trim() || homedir(), env);
  return Object.keys(decrypt(file, env)).filter((name) => secretName.test(name));
};

// A project's development keys on this machine, for its runs: none when it has no file. Only
// `ctrl run serve` reads them, into workerd's memory.
export const projectSecrets = (project: string, env: NodeJS.ProcessEnv): Record<string, string> => {
  const file = projectSecretsFile(project, env);
  if (!existsSync(file)) return {};
  return Object.fromEntries(
    Object.entries(decrypt(file, env)).filter(
      ([name, value]) => secretName.test(name) && !isReservedEnvName(name) && value !== "",
    ),
  );
};

// Every project's development keys on this machine, so telemetry and copied logs redact them.
export const allProjectSecrets = (env: NodeJS.ProcessEnv) => {
  let files: string[];
  try {
    files = readdirSync(projectSecretsDir(env)).filter((file) => file.endsWith(".enc.env"));
  } catch {
    return [];
  }
  return files.flatMap((file) => {
    try {
      return Object.entries(projectSecrets(file.slice(0, -".enc.env".length), env));
    } catch {
      return [];
    }
  });
};
