// What a task cost the sandbox container: the cgroup v2 counters of the whole container, the dev
// server and the agents included. `task start` keeps the CPU counter and resets the memory peak
// where the kernel allows it; the first `task result` that finds the task done reads both again
// and keeps the answer, so later reads report the same numbers. OR_CGROUP moves the cgroup folder,
// for tests.
import { existsSync, readFileSync, writeFileSync } from "node:fs";

export type Usage = { cpu_seconds?: number; memory_peak_bytes?: number };

const folder = (env: NodeJS.ProcessEnv) => env.OR_CGROUP || "/sys/fs/cgroup";

const number = (file: string, pick?: RegExp) => {
  try {
    const text = readFileSync(file, "utf8");
    const value = Number(pick ? pick.exec(text)?.[1] : text.trim());
    return Number.isFinite(value) ? value : undefined;
  } catch {
    return undefined;
  }
};

const cpuMicros = (env: NodeJS.ProcessEnv) =>
  number(`${folder(env)}/cpu.stat`, /^usage_usec (\d+)$/m);

export const startUsage = (out: string, env: NodeJS.ProcessEnv = process.env) => {
  const cpu = cpuMicros(env);
  if (cpu !== undefined) writeFileSync(`${out}.cpu0`, String(cpu));
  try {
    // Resets the peak for readers of this file descriptor on kernels that allow it.
    writeFileSync(`${folder(env)}/memory.peak`, "0");
  } catch {
    // Older kernels: the peak counts from the container's start.
  }
};

export const taskUsage = (out: string, env: NodeJS.ProcessEnv = process.env): Usage => {
  const kept = `${out}.usage`;
  if (existsSync(kept)) return JSON.parse(readFileSync(kept, "utf8")) as Usage;
  const usage: Usage = {};
  const start = number(`${out}.cpu0`);
  const now = cpuMicros(env);
  if (start !== undefined && now !== undefined) usage.cpu_seconds = (now - start) / 1e6;
  const peak = number(`${folder(env)}/memory.peak`);
  if (peak !== undefined) usage.memory_peak_bytes = peak;
  writeFileSync(kept, JSON.stringify(usage));
  return usage;
};
