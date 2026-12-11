// How runs share one host: the most runs it keeps active (OR_MAX_RUNS) and each run's share of the
// Docker VM's CPUs and memory, which `ctrl run serve` applies to the run's sandbox container.
import { run, runAsync } from "./process.ts";

export const defaultMaxRuns = 3;

// OR_MAX_RUNS: a positive integer, 3 when unset.
export const maxRuns = (env: NodeJS.ProcessEnv): number => {
  const value = env.OR_MAX_RUNS?.trim();
  if (!value) return defaultMaxRuns;
  if (!/^[1-9][0-9]*$/.test(value) || !Number.isSafeInteger(Number(value))) {
    throw new Error(`OR_MAX_RUNS must be a positive integer, not ${value}.`);
  }
  return Number(value);
};

export type DockerResources = { cpus: number; memoryBytes: number };

export type Limits = {
  // `docker update --cpus`: the VM's CPUs divided by the cap, at least 1, one decimal.
  cpus: number;
  // `docker update --memory` and `--memory-swap`: the VM's memory divided by the cap, in bytes.
  memoryBytes: number;
  // OR_CPUS in the sandbox: the CPU limit rounded down, at least 1.
  workers: number;
};

export const limitsFor = (resources: DockerResources, max: number): Limits => {
  const cpus = Math.max(1, Math.round((resources.cpus / max) * 10) / 10);
  return {
    cpus,
    memoryBytes: Math.floor(resources.memoryBytes / max),
    workers: Math.max(1, Math.floor(cpus)),
  };
};

// The Docker VM's CPU count and memory, from docker info.
export const dockerResources = (env: NodeJS.ProcessEnv): DockerResources => {
  const { stdout } = run("docker", ["info", "--format", "{{.NCPU}} {{.MemTotal}}"], {
    env,
    what: "Reading the Docker VM's resources",
    timeout: 20_000,
  });
  const [cpus, memoryBytes] = stdout.trim().split(/\s+/).map(Number);
  if (!(cpus > 0) || !(memoryBytes > 0)) {
    throw new Error(`docker info reported no CPU count and memory: ${stdout.trim() || "(empty)"}`);
  }
  return { cpus, memoryBytes };
};

// The docker update arguments that apply the limits. Memory and swap are equal: no swap.
export const updateArgs = (container: string, limits: Limits) => [
  "update",
  "--cpus",
  String(limits.cpus),
  "--memory",
  String(limits.memoryBytes),
  "--memory-swap",
  String(limits.memoryBytes),
  container,
];

export const applyLimits = async (container: string, limits: Limits, env: NodeJS.ProcessEnv) => {
  await runAsync("docker", updateArgs(container, limits), {
    env,
    what: `docker update of ${container}`,
    timeout: 60_000,
  });
};
