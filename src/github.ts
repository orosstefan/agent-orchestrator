// GitHub as the runner's token sees it. ctrl reads GitHub only with that token, never through the
// user's own remote, which may ask for their SSH key.
import { CommandError, run } from "./process.ts";

// owner/name from a GitHub remote URL, https or SSH. The configured URL, before any insteadOf.
export const githubRepo = (url: string) => {
  const match = /github\.com[:/]([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/.exec(url.trim());
  if (!match) throw new Error(`origin is not a GitHub repository: ${url}`);
  return `${match[1]}/${match[2]}`;
};

// The GitHub repository of a local checkout's origin.
export const originRepo = (cwd: string, env: NodeJS.ProcessEnv) => {
  const result = run("git", ["config", "--get", "remote.origin.url"], {
    cwd,
    env,
    allowFailure: true,
  });
  if (result.status !== 0) throw new CommandError(`${cwd} has no origin remote.`, result.stderr);
  return githubRepo(result.stdout);
};

// Fetches a GitHub branch into refs/or/github/<branch> of the repository at `cwd`, and returns
// its commit. No local branch changes.
export const fetchBranch = (
  cwd: string,
  env: NodeJS.ProcessEnv,
  repo: string,
  branch: string,
  token: string,
) => {
  const ref = `refs/or/github/${branch}`;
  const result = run(
    "git",
    [
      "-c",
      "credential.helper=",
      "-c",
      'credential.helper=!f() { echo username=x-access-token; echo "password=$GH_TOKEN"; }; f',
      "fetch",
      "-q",
      "--no-tags",
      `https://github.com/${repo}.git`,
      `+refs/heads/${branch}:${ref}`,
    ],
    {
      cwd,
      env: { ...env, GH_TOKEN: token, GIT_TERMINAL_PROMPT: "0" },
      allowFailure: true,
    },
  );
  if (result.status !== 0) {
    throw new CommandError(
      /couldn't find remote ref/.test(result.stderr)
        ? `${repo} has no ${branch} branch on GitHub. Create it first.`
        : `Could not fetch ${branch} of ${repo} from GitHub: ${result.stderr.trim()}`,
      result.stdout,
      result.stderr,
    );
  }
  return run("git", ["rev-parse", ref], { cwd, env }).stdout.trim();
};
