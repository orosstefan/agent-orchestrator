#!/usr/bin/env node
// ctrl's entry point: routes a command to its handler in src/commands, which runs with this
// process's environment, folder, and streams.
import { commands } from "./commands/index.ts";
import { invoke, type Ctx } from "./commands/shared.ts";
import { usage } from "./commands/usage.ts";
import { loadSecrets } from "./commands/secrets-source.ts";

const ctx: Ctx = {
  env: process.env,
  cwd: process.cwd(),
  stdin: process.stdin,
  stdout: process.stdout,
  stderr: process.stderr,
  usage,
};

const main = async (args: string[]): Promise<number> => {
  const [command, ...rest] = args;
  if (args.length === 1 && (command === "--help" || command === "-h")) {
    ctx.stdout.write(`${usage}\n`);
    return 0;
  }
  const handler = command !== undefined && Object.hasOwn(commands, command) && commands[command];
  if (!handler) {
    ctx.stderr.write(`${usage}\n`);
    return 2;
  }
  return invoke(loadSecrets(await handler()), rest, ctx);
};

process.exitCode = await main(process.argv.slice(2));
