// The ctrl commands that act on an issue. Each runs inside the recorder (`recordingErrors`), which
// writes any error it throws as one error span in the issue's trace, so no path has to remember
// to. A test lists them and fails when cli.ts gains a command that is in neither list.
export const issueCommands = [
  "draft",
  "approve",
  "dispatch",
  "close",
  "run serve",
  "run agent",
  "run shell",
  "run logs",
  "run follow",
  "run answer",
  "run ask",
] as const;

export type IssueCommand = (typeof issueCommands)[number];

// The commands that do not act on one issue, and so leave no error span: they read, check, run
// for another machine (`host`, whose errors are recorded where the command was typed), or
// start no work of their own.
export const otherCommands = [
  "check",
  "test",
  "projects",
  "secrets",
  "host",
  "trace",
  "logs",
  "preview",
  "issues",
] as const;
