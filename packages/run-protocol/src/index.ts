// What ctrl and a run's tabs share with a runner: the job they submit, what a run looks like,
// and how to answer it. Plain TypeScript with no Workers or Node APIs, so both sides import it.
export * from "./contract.ts";
export * from "./lifecycle.ts";
export * from "./trace.ts";
