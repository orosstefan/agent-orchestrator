// The environment a task's sandbox command gets from the runner. Nx compares the working tree
// with NX_BASE, the run's starting commit, so a check, the builder's or the verify step's, covers
// only what the run changed. NX_HEAD is never set: it would exclude uncommitted edits.
export const taskEnv = (baseCommit: string, agentLogin?: string): Record<string, string> => ({
  NX_BASE: baseCommit,
  ...(agentLogin === undefined
    ? {}
    : { OR_AGENT_LOGIN: agentLogin, OR_AGENT_ENV: JSON.stringify(agentRetryEnv) }),
});

// What the agent CLIs get so a turn rides out a network drop on its own retries. Claude Code
// retries a failed request up to CLAUDE_CODE_MAX_RETRIES times with growing delays, and clamps the
// value to 15, its most; API_TIMEOUT_MS bounds each request. Codex keeps its defaults: its
// built-in OpenAI provider takes no retry settings, and a custom provider for the ChatGPT login
// is not proven to work. A turn that still fails goes through the runner's own retries.
export const agentRetryEnv = { CLAUDE_CODE_MAX_RETRIES: "15", API_TIMEOUT_MS: "600000" };

// The environment of the run's sandbox container, set when it starts. OR_CPUS, the CPU limit
// ctrl run serve applied rounded down (empty when it could not be worked out), is how many tasks
// Nx runs at once and how many workers each vitest run uses, so a limited sandbox does not
// overload itself.
// OR_PREVIEW_URL, the device preview's address, is set only for a run whose job has a preview.
export const sandboxEnv = (
  cpus: string | undefined,
  previewUrl?: string,
): Record<string, string> => ({
  ...(cpus && /^[1-9][0-9]*$/.test(cpus)
    ? { OR_CPUS: cpus, NX_PARALLEL: cpus, VITEST_MAX_WORKERS: cpus }
    : {}),
  ...(previewUrl ? { OR_PREVIEW_URL: previewUrl } : {}),
});
