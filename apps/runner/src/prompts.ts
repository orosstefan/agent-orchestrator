import { branchFor, type Job, type Preview } from "@orchestrator/run-protocol";
import {
  minorEnd,
  minorStart,
  stepsEnd,
  stepsStart,
  type PersonRequest,
} from "@orchestrator/sandbox/results";

const brief = (job: Job) =>
  [
    `Issue ${job.issue}: ${job.title}`,
    "",
    job.description.trim(),
    "",
    "Acceptance criteria:",
    job.acceptance.trim() || "(none given)",
    ...(job.epic
      ? [
          "",
          `This issue is part of the epic ${job.epic.issue}: ${job.epic.title}. The epic's brief holds the decisions its issues share; build this issue within them. Only this issue's acceptance criteria are yours to meet.`,
          "",
          job.epic.description.trim(),
          "",
          "The epic's acceptance criteria, met by all its issues together:",
          job.epic.acceptance.trim() || "(none given)",
        ]
      : []),
  ].join("\n");

export const builderPrompt = (job: Job) =>
  `You are implementing one approved issue in this repository, on branch ${branchFor(job)}.

${brief(job)}

Rules:
- Follow the repository's AGENTS.md or CLAUDE.md and its existing conventions.
- Stay within the issue's scope. If the work cannot be done within it, stop and explain why in your final message.
- Run the project's check command, \`${job.check}\`, before you finish and fix what fails. It is the check in this sandbox, also where the repository's guidance names another command.
- Wait for any check or test you start to finish, and read its result, before you end your turn. Do not end a turn while a test you started is still running.
- Never commit, merge, rebase, or push, and do not change Git configuration. The runner commits your working tree and resolves conflicts with staging itself. Leave your changes in the working tree.
${job.ui ? `${job.preview ? deviceRules(job, job.preview) : browserRules(job)}\n` : ""}- End with a short summary of what you changed.`;

// A UI run's sandbox has a browser the person reviewing watches live, view-only.
const browserRules = (job: Job) =>
  `- This is a UI issue. A Chromium browser is already running in this sandbox, on a screen the person reviewing your work watches live. Its DevTools endpoint is http://localhost:9222.
- Run the dev server only with \`or-dev start\`. It runs the project's \`${job.dev?.command ?? "dev"}\` in the background and keeps it running after your turn. It prints the address it serves the app on, and \`or-dev url\` prints it again. Use \`or-dev restart\` after a change its watcher does not pick up, and \`or-dev log\` to read its output. Keep the project's port: set no port of your own.
- Check your work in that browser with Playwright CLI: \`playwright-cli attach --cdp=http://localhost:9222\`, then \`playwright-cli goto "$(or-dev url)/<path>"\`, \`playwright-cli snapshot\`, and \`playwright-cli screenshot\`. \`or-dev url\` has no trailing slash, so join a path with one slash. Open the page the person will use, not an API or internal port.
- Before you finish, leave that browser open on the pages the person reviewing should try, as the issue names them: each page in its own tab (\`playwright-cli tab-new\`, or \`window.open\`), at a working address of the dev server, the first page in front, loaded, with no blank or error tabs left over (close those). Do not close the browser, and keep the dev server running.
- In your summary, list the addresses you opened.`;

// A device-preview run has no browser: the person tries the app on their own iPhone.
const deviceRules = (job: Job, preview: Preview) =>
  `- This is a UI issue that the person tests on their own iPhone, not you. You cannot see or control the phone, and nothing in this sandbox can reach it.
- Run the dev server only with \`or-dev start\`. It runs the project's \`${job.dev?.command ?? "dev"}\` in the background and keeps it running after your turn. Use \`or-dev restart\` after a change its watcher does not pick up.
- The dev server must serve on port ${preview.port}, the port the project's recipe declares. \`OR_PREVIEW_URL\` is the address the phone reaches it at.
- Read what the app prints, warnings and errors included, with \`or-dev log\`.
- Before you finish, leave the dev server running with this change.`;

// One more turn when the front tab of the visible browser is blank, an about: page, or an HTTP
// error page at the preview gate.
export const openPagesPrompt = (problem: string) =>
  `The person reviewing is about to try this change in the sandbox's visible browser (DevTools at http://localhost:9222), and its front tab is wrong: ${problem}
Open the pages the issue's preview names, each in its own tab at a working address of the dev server (\`$(or-dev url)/<path>\`, one slash between them), the first one in front and loaded. Close blank, about: and error tabs. Do not change the code. List the addresses you opened in your summary.`;

export const checkRepairPrompt = (job: Job, output: string) =>
  `The runner committed your changes and ran \`${job.check}\`. It failed. Fix the cause, run the check again, and summarize the fix. The last lines of its output:

\`\`\`
${output.trim()}
\`\`\``;

const listed = (findings: Finding[]) =>
  findings
    .map(
      (finding) =>
        `- ${finding.file ? `${finding.file}: ` : ""}${finding.summary}${finding.scenario ? ` Failure scenario: ${finding.scenario}` : ""}`,
    )
    .join("\n");

// Only the blocking findings are work for the builder. Minor ones go to the PR body.
export const reviewRepairPrompt = (findings: Finding[]) =>
  [
    "A reviewer checked your commit. Fix the blocking findings below, run the project's check again, and summarize the fixes. Fix only these: do not change code for anything else the reviewer may have noticed.",
    `\n${listed(findings.filter((finding) => finding.severity === "blocking"))}`,
  ].join("\n");

// `context` is why the run stopped, such as the review's blocking findings or the check's output.
export const guidancePrompt = (text: string, context: string) =>
  `The run stopped and asked me for a decision. This is why it stopped:

${context.trim()}

Continue with my guidance below, run the project's check again, and summarize what you did.

${text.trim()}`;

// A later review gets the previous one's findings, so it checks the fixes rather than grading
// the whole change again.
export const reviewerPrompt = (
  job: Job,
  commit: string,
  previous?: { commit: string; findings: Finding[] },
  requests: PersonRequest[] = [],
) =>
  `You are reviewing a candidate change before it becomes a pull request. Do not modify any files in this checkout or in /workspace/repo.

${brief(job)}
${requests.length ? `\n${requestsSection(requests, !!previous)}\n` : ""}
The candidate is commit ${commit}. The base is ${job.baseCommit}. ${previous ? `The whole change is \`git diff ${job.baseCommit} ${commit}\`, for context; in this re-review you judge the work since the previous candidate, as described below.` : `See the change with \`git diff ${job.baseCommit} ${commit}\`.`} The project's check (\`${job.check}\`) passed on this commit.
${previous ? `\n${previousReview(previous, commit)}\n` : ""}
${previous ? "Go through each acceptance criterion, and each request the person made during the run only as it bears on whether a criterion still holds, and state" : "Go through each acceptance criterion and each request the person made during the run, and state"} for each whether the change meets it, with the evidence: the diff, a test${job.ui ? (job.preview ? ", or the dev server's log" : ", or the browser") : ""}. Your closing paragraph lists the criteria and whether each is met.

Judge whether the change can merge, against the issue and what the person asked for, not whether it is perfect. Do not hunt for bugs. Findings the person chose to leave for later in their guidance, or accepted at an earlier gate, are minor.

${previous ? "In this re-review, the limits above on what may block come first; the definition below says what kind of problem counts at all.\n\n" : ""}A finding is "blocking" only when it is one of:
- an acceptance criterion or a person's request that is not met;
- the change breaks something that worked before: existing behavior or an existing test;
- a security problem, such as a secret reaching output, logs, telemetry, or another machine.
Each blocking finding names the criterion, the broken behavior, or the security problem it is about, and its failure scenario. A bug in new code is blocking only when it makes one of these true. Edge cases, hardening, races, unusual inputs or configuration, style, dependency and version choices, and text in the issue's scope that no acceptance criterion states are never blocking; they are minor.

${previous ? "In this re-review, raise no new findings at all except a security problem or a criterion that now fails." : "List at most 3 minor notes, the ones most worth the person's attention. They go to the PR body."}

Every blocking finding must state its failure scenario in the "scenario" field: the inputs or sequence of events, and the wrong result. A blocking finding without a scenario counts as minor.
${job.ui ? `\n${job.preview ? reviewerDevice : reviewerBrowser}\n` : ""}
Write your verdict as JSON to the verdict file named at the end of this prompt, in this shape:
{"verdict": "pass" | "changes", "findings": [{"severity": "blocking" | "minor", "file": "path or empty", "summary": "one sentence", "scenario": "inputs or events, and the wrong result; required when blocking"}]}

End with a one-paragraph summary of your verdict.`;

// What the person asked for during the run amends the issue, so the review judges the change
// against it.
const requestsSection = (requests: PersonRequest[], rereview: boolean) =>
  `What the person asked for during the run, in the order they asked, with the time. These requests amend the issue: where one conflicts with the acceptance criteria or the scope above, the request wins. A change the person asked for is never a scope finding. ${rereview ? "In this re-review, a request that an earlier blocking finding named and that is still not done stays blocking; a request first raised now blocks only when it makes an acceptance criterion fail." : "A request that was not done is a blocking finding."} Some of these turns are only questions and need no change.

${requests.map((request) => `- ${request.at}: ${indent(request.text)}`).join("\n")}`;

const indent = (text: string) => text.trim().replaceAll("\n", "\n  ");

const previousReview = (previous: { commit: string; findings: Finding[] }, commit: string) =>
  `This is a re-review. An earlier review of ${previous.commit} found the blocking problems below, and the builder has worked on them since. Check only that each one is fixed and that every acceptance criterion still holds; \`git diff ${previous.commit} ${commit}\` shows the work since. Block only on: an earlier blocking finding that is not fixed; a criterion that now fails; or a security problem. Raise no other new finding as blocking.

${listed(previous.findings.filter((finding) => finding.severity === "blocking"))}`;

const reviewerDevice = `This is a UI issue. The run's dev server is already running this candidate from /workspace/repo (\`or-dev status\`, \`or-dev log\`). Judge the change from the diff, the tests, and \`or-dev log\`. Do not start another dev server. The person tries the app on their iPhone; you cannot.`;

const reviewerBrowser = `This is a UI issue. The run's dev server is already running this candidate from /workspace/repo (\`or-dev status\`, \`or-dev log\`), and Chromium in this sandbox shows it, with DevTools at http://localhost:9222. Try the app there with Playwright CLI: \`playwright-cli attach --cdp=http://localhost:9222\`, then \`playwright-cli goto "$(or-dev url)"\`, \`playwright-cli snapshot\`, and \`playwright-cli screenshot\`. Do not start another dev server, and do not copy the project elsewhere to run it. The person may be watching that browser.`;

// A conflict resolution's turns come from the resolver, never the builder, and the runner does
// all the git: the resolver edits the conflicted files and nothing else.
const resolverRules = `Rules:
- Resolve only the conflicted files, keeping the intent of both sides.
- Make no other edits, refactors, or fixes.
- Do not commit, merge, rebase, or push, and do not change Git configuration. The runner commits your resolution and pushes it itself.
- If a conflict cannot be resolved without a decision, stop and say why.
- Make the last line of your final message exactly \`RESOLVED\` when every conflict is resolved, or \`STOPPED\` when you stopped for a decision.`;

export const resolverPrompt = (job: Job, base: string, files: string[]) =>
  `You are resolving the conflicts between a pull request's branch and ${base} in this repository. The runner started merging ${base} into the branch ${branchFor(job)} and left conflict markers in the conflicted files.

Issue ${job.issue}: ${job.title}

Branch: ${branchFor(job)}
Base branch: ${base}
Conflicted files:
${files.map((file) => `- ${file}`).join("\n")}

${resolverRules}
- Before that last line, summarize how you resolved each file.`;

// What the resolver does when conflict markers were left in the files, or its checks failed or
// the review blocked: the same limits as its first turn.
export const resolverRepairPrompt = (repair: string) =>
  `${repair}\n\nYou are still only resolving the conflicts with the base branch.\n\n${resolverRules}`;

// A review of a conflict resolution judges the resolution only: the merge commit against both of
// its parents.
export const resolutionReviewerPrompt = (
  job: Job,
  resolution: { commit: string; ours: string; theirs: string; base: string },
  previous?: { commit: string; findings: Finding[] },
) =>
  `You are reviewing a conflict resolution before it goes to a pull request. Do not modify any files in this checkout or in /workspace/repo.

The pull request for issue ${job.issue} (${job.title}) conflicted with ${resolution.base}. The runner merged ${resolution.base} into the run's branch ${branchFor(job)}, a resolver agent resolved the conflicts, and the runner committed the result as ${resolution.commit}. This round is only a conflict resolution. The project's check (\`${job.check}\`) passed on it.

The two sides: the branch's own work is ${resolution.ours} and ${resolution.base} is ${resolution.theirs}. Compare the resolution against both: \`git diff ${resolution.ours} ${resolution.commit}\` should show only what ${resolution.base} brought in, and \`git diff ${resolution.theirs} ${resolution.commit}\` only what the branch's work adds on top of it. Flag a change either side made that the resolution lost, and any edit beyond the conflicts. Ignore the rest of the pull request: its design, scope, tests, and style were reviewed before.
${previous ? `\nThis is a re-review. An earlier review of ${previous.commit} found the blocking problems below, and the resolver has worked on them since. Check that each one is fixed, and look for regressions in \`git diff ${previous.commit} ${resolution.commit}\`.\n\n${listed(previous.findings.filter((finding) => finding.severity === "blocking"))}\n` : ""}
A finding is "blocking" only when it is one of:
- a change from either side that the resolution lost, or applied wrongly, with the concrete failure scenario;
- an edit beyond the conflicts that changes behavior;
- a conflict marker left in a file.
Everything else is "minor". Every blocking finding must state its failure scenario in the "scenario" field. A blocking finding without a scenario counts as minor.
${job.ui ? `\n${job.preview ? reviewerDevice : reviewerBrowser}\n` : ""}
Write your verdict as JSON to the verdict file named at the end of this prompt, in this shape:
{"verdict": "pass" | "changes", "findings": [{"severity": "blocking" | "minor", "file": "path or empty", "summary": "one sentence", "scenario": "inputs or events, and the wrong result; required when blocking"}]}

End with a one-paragraph summary of your verdict.`;

export type Finding = {
  severity: "blocking" | "minor";
  file: string;
  summary: string;
  scenario: string;
};
export type Verdict = { pass: boolean; findings: Finding[] };

// A verdict passes when it lists no blocking finding, whether it says pass or changes. A finding marked blocking
// without a scenario is minor. A verdict of changes with only minor findings passes.
export const parseVerdict = (text: string): Verdict => {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new Error(`The reviewer's verdict is not JSON: ${text.slice(0, 200)}`);
  }
  const raw = value as { verdict?: unknown; findings?: unknown };
  if (raw.verdict !== "pass" && raw.verdict !== "changes") {
    throw new Error(`The reviewer's verdict must be "pass" or "changes": ${text.slice(0, 200)}`);
  }
  const findings = (Array.isArray(raw.findings) ? raw.findings : []).map((item) => {
    const finding = (item ?? {}) as Record<string, unknown>;
    const scenario = typeof finding.scenario === "string" ? finding.scenario.trim() : "";
    return {
      severity: finding.severity === "blocking" && scenario ? "blocking" : "minor",
      file: typeof finding.file === "string" ? finding.file : "",
      summary: typeof finding.summary === "string" ? finding.summary : JSON.stringify(item),
      scenario,
    } satisfies Finding;
  });
  return { pass: !findings.some((finding) => finding.severity === "blocking"), findings };
};

// The PR's body: the issue's acceptance criteria, which the check, the review, and a UI run's
// preview passed before it opened, so their checkboxes are ticked; then what the run did.
// A request's text goes into the PR as typed, except for the run's known secret values.
// A Codex login is base64 JSON (or JSON) holding tokens. Each token inside is a credential on
// its own, so it is redacted as well as the whole value.
const loginTokens = (value: string) => {
  const found: string[] = [];
  const walk = (node: unknown) => {
    if (Array.isArray(node)) node.forEach(walk);
    else if (node && typeof node === "object") {
      for (const [key, item] of Object.entries(node)) {
        if (typeof item === "string" && /(token|api_?key)$/i.test(key) && item) found.push(item);
        else walk(item);
      }
    }
  };
  // No Buffer: the Worker runs without Node compatibility.
  const decoded = () =>
    new TextDecoder().decode(Uint8Array.from(atob(value), (c) => c.charCodeAt(0)));
  for (const text of [() => value, decoded]) {
    try {
      walk(JSON.parse(text()));
    } catch {}
  }
  return found;
};

export const redact = (text: string, secrets: Record<string, string | undefined>) => {
  let result = text;
  const known = Object.entries(secrets)
    .filter((entry): entry is [string, string] => !!entry[1])
    .flatMap(([name, value]) => [
      [name, value] as const,
      ...loginTokens(value).map((token) => [`${name}.token`, token] as const),
    ])
    .sort((a, b) => b[1].length - a[1].length);
  for (const [name, value] of known) result = result.replaceAll(value, `[redacted:${name}]`);
  return result;
};

const asked = (requests: PersonRequest[], secrets: Record<string, string | undefined>) =>
  requests.length
    ? [
        "",
        "## Asked for during the run",
        "",
        ...requests.map((request) => `- ${request.at}: ${indent(redact(request.text, secrets))}`),
      ]
    : [];

export const pullRequestBody = (
  job: Job,
  steps: string[],
  requests: PersonRequest[] = [],
  secrets: Record<string, string | undefined> = {},
  minor: Finding[] = [],
) =>
  [
    `Implements ${job.issue}, built and reviewed by the orchestrator runner (run \`${job.runId}\`, builder ${job.builder}, reviewer ${job.reviewer}).`,
    "",
    "## Acceptance criteria",
    "",
    job.acceptance.trim().replace(/^(\s*[-*] )\[ \]/gm, "$1[x]") || "(none given)",
    "",
    "## Steps",
    "",
    stepsStart,
    ...steps.map((step, index) => `${index + 1}. ${step}`),
    stepsEnd,
    ...asked(requests, secrets),
    "",
    minorStart,
    ...(minor.length
      ? [
          "## Minor findings from the review",
          "",
          "Not fixed in this run.",
          "",
          ...minor.map(
            (finding) =>
              `- ${finding.file ? `${indent(redact(finding.file, secrets))}: ` : ""}${indent(redact(finding.summary, secrets))}`,
          ),
        ]
      : []),
    minorEnd,
  ].join("\n");
