// The job ctrl submits to a runner.

export const agents = ["claude", "codex"] as const;
export type Agent = (typeof agents)[number];
export const stagingBranch = "staging";
// Starts the message of a failure that retrying cannot fix; the run fails instead of pausing.
export const noRecovery = "This run cannot continue:";

export type Job = {
  runId: string;
  // n of `run #<n>`: this dispatch's place among the issue's dispatches, counted from 1.
  runNumber: number;
  project: string;
  issue: string;
  title: string;
  // The issue's Beads type (feature, bug, task, chore, ...), which gives its commits' type. A
  // type the runner does not know commits as chore.
  issueType?: string;
  description: string;
  acceptance: string;
  // The epic the issue belongs to. Its brief holds the decisions its children share, so the
  // builder and reviewer get it with the issue's own.
  epic?: EpicBrief;
  ui: boolean;
  // GitHub repository as owner/name, where the PR opens.
  repo: string;
  baseBranch: string;
  baseCommit: string;
  install?: string;
  check: string;
  // A UI run's dev server, run with or-dev in the sandbox and opened in the run's browser.
  dev?: { command: string };
  // The recipe's device preview (customizations.orchestrator.preview): the sandbox port of the
  // app's dev server, served to the person's tailnet, and the link to open it from a phone, with
  // ${url} for the address. Absent: the run has no device preview.
  preview?: Preview;
  // The project's git identity (user.name and user.email as ctrl dispatch read them): every
  // commit the run makes is authored and committed as it.
  git: GitIdentity;
  builder: Agent;
  reviewer: Agent;
  // Resolves the PR's conflicts with staging, in a session of its own.
  resolver: Agent;
  // Automatic repair rounds across verify and review before the run asks for a decision.
  repairs: number;
  // False ends the run as reviewed where it would publish: nothing is pushed and no PR opens.
  // Absent means true.
  publish?: boolean;
};

export type GitIdentity = { name: string; email: string };

export type Preview = { device: "ios"; port: number; link: string };

export type EpicBrief = { issue: string; title: string; description: string; acceptance: string };

// The job as submitted: the job plus the base snapshot, a base64 git pack of the base commit and
// the objects of its tree, without its ancestors. The sandbox checks it out as a shallow
// repository whose history is that one commit.
export type Submission = Job & { pack: string };

// The most one submission may hold, as JSON: one call to the run's Durable Object carries at most
// 32 MiB, and the job and the call's own framing need room beside the pack.
export const submissionLimit = 31 * 2 ** 20;

// One run per approved version of an issue. A changed approval gives a new ID. The ID is also
// the Workflow instance ID, the Durable Object name, and the preview host name, so it keeps to
// lowercase letters, digits, and hyphens.
export const runIdFor = (project: string, issue: string, fingerprint: string) =>
  `${project}-${issue}-${fingerprint.slice(0, 8)}`.toLowerCase().replace(/[^a-z0-9-]/g, "-");

// The PR's title: the issue's title after its ID.
export const pullRequestTitle = (job: Pick<Job, "issue" | "title">) =>
  `[${job.issue}] ${job.title}`;

const commitTypes: Record<string, string> = { feature: "feat", bug: "fix" };
const headerLimit = 100;

// The Conventional Commits type of the run's commits and branch: feature is feat, bug is fix,
// every other issue type is chore.
const commitType = (job: Pick<Job, "issueType">) => commitTypes[job.issueType ?? ""] ?? "chore";

// The header of the run's commits, as Conventional Commits: `<type>: <subject> (<issue>)`. The
// subject is the issue's title with its first letter lowercased, cut at a word to keep the header
// within 100 characters (@commitlint/config-conventional) with the issue ID at its end.
export const commitHeader = (job: Pick<Job, "issue" | "title" | "issueType">) => {
  const type = commitType(job);
  const prefix = `${type}: `;
  const suffix = ` (${job.issue})`;
  const room = Math.max(1, headerLimit - prefix.length - suffix.length);
  const clean = (value: string) => value.replace(/[\s.,;:]+$/, "");
  let title = clean(job.title.replace(/\s+/g, " ").trim());
  title = title.charAt(0).toLowerCase() + title.slice(1);
  if (title.length > room) {
    const words = title.split(" ");
    let cut = words[0];
    for (const word of words.slice(1)) {
      if (cut.length + 1 + word.length > room) break;
      cut = `${cut} ${word}`;
    }
    title = clean(cut.slice(0, room));
  }
  return `${prefix}${title}${suffix}`;
};

// A run commit's message: the header, then the body naming the turn or step that made it.
export const commitMessage = (job: Pick<Job, "issue" | "title" | "issueType">, body: string) =>
  `${commitHeader(job)}\n\n${body.trim()}\n`;

// The run's branch, `<type>/<slug>`: the type of the commit header, then the issue ID and title
// slugged, cut at a word to stay within 40 characters. The issue ID keeps issues with the same
// title apart.
export const branchFor = (job: Pick<Job, "issue" | "title" | "issueType">) => {
  const words = `${job.issue} ${job.title}`.toLowerCase().match(/[a-z0-9]+/g) ?? [];
  let slug = words[0] ?? "";
  for (const word of words.slice(1)) {
    if (slug.length + 1 + word.length > 40) break;
    slug = `${slug}-${word}`;
  }
  return `${commitType(job)}/${slug}`;
};

export const runIdPattern = /^[a-z0-9][a-z0-9-]{0,62}$/;

const text = (value: unknown, name: string, required = true) => {
  if (value === undefined && !required) return undefined;
  if (typeof value !== "string" || (required && value.trim() === "")) {
    throw new Error(`job.${name} must be a non-empty string`);
  }
  return value;
};

// A device preview setting, checked: the device ios, a port from 1 to 65535, and a link that
// contains ${url}. `name` is the setting's name in the error, which names the field it refuses.
export const parsePreview = (value: unknown, name: string): Preview => {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${name} must be an object with device, port, and link.`);
  }
  const { device, port, link } = value as Record<string, unknown>;
  if (device !== "ios") throw new Error(`${name}.device must be "ios".`);
  if (!Number.isInteger(port) || (port as number) < 1 || (port as number) > 65535) {
    throw new Error(`${name}.port must be a whole number from 1 to 65535.`);
  }
  if (typeof link !== "string" || !link.includes("${url}")) {
    throw new Error(name + ".link must be a string that contains ${url}.");
  }
  return { device, port: port as number, link };
};

// Checks a submission at the runner boundary. Returns the job and the base pack separately.
export const parseSubmission = (value: unknown): { job: Job; pack: string } => {
  if (!value || typeof value !== "object") throw new Error("job must be a JSON object");
  const raw = value as Record<string, unknown>;
  const runId = text(raw.runId, "runId")!;
  if (!runIdPattern.test(runId)) throw new Error(`job.runId is not a valid run ID: ${runId}`);
  if (!/^[\w.-]+\/[\w.-]+$/.test(String(raw.repo))) {
    throw new Error("job.repo must be a GitHub owner/name");
  }
  if (!/^[0-9a-f]{40}$/.test(String(raw.baseCommit))) {
    throw new Error("job.baseCommit must be a full commit hash");
  }
  if (raw.baseBranch !== stagingBranch) {
    throw new Error(`job.baseBranch must be ${stagingBranch}`);
  }
  for (const role of ["builder", "reviewer"] as const) {
    if (!agents.includes(raw[role] as Agent)) {
      throw new Error(`job.${role} must be one of ${agents.join(", ")}`);
    }
  }
  // A job submitted before resolvers existed has none: claude, the dispatch default.
  if (raw.resolver !== undefined && !agents.includes(raw.resolver as Agent)) {
    throw new Error(`job.resolver must be one of ${agents.join(", ")}`);
  }
  const repairs = raw.repairs ?? 1;
  if (!Number.isInteger(repairs) || (repairs as number) < 0) {
    throw new Error("job.repairs must be a whole number");
  }
  let dev: Job["dev"];
  if (raw.dev !== undefined) {
    const candidate = (raw.dev ?? {}) as Record<string, unknown>;
    dev = { command: text(candidate.command, "dev.command")! };
  }
  const preview = raw.preview === undefined ? undefined : parsePreview(raw.preview, "job.preview");
  if (raw.ui === true && !dev) throw new Error("a ui issue needs the project's dev command");
  let epic: EpicBrief | undefined;
  if (raw.epic !== undefined) {
    const candidate = (raw.epic ?? {}) as Record<string, unknown>;
    epic = {
      issue: text(candidate.issue, "epic.issue")!,
      title: text(candidate.title, "epic.title")!,
      description: text(candidate.description, "epic.description", false) ?? "",
      acceptance: text(candidate.acceptance, "epic.acceptance", false) ?? "",
    };
  }
  if (!Number.isInteger(raw.runNumber) || (raw.runNumber as number) < 1) {
    throw new Error("job.runNumber must be a positive whole number");
  }
  const identity = (raw.git ?? {}) as Record<string, unknown>;
  const git: GitIdentity = {
    name: text(identity.name, "git.name")!,
    email: text(identity.email, "git.email")!,
  };
  const job: Job = {
    runId,
    runNumber: raw.runNumber as number,
    project: text(raw.project, "project")!,
    issue: text(raw.issue, "issue")!,
    title: text(raw.title, "title")!,
    ...(text(raw.issueType, "issueType", false) ? { issueType: raw.issueType as string } : {}),
    description: text(raw.description, "description", false) ?? "",
    acceptance: text(raw.acceptance, "acceptance", false) ?? "",
    ...(epic ? { epic } : {}),
    ui: raw.ui === true,
    repo: raw.repo as string,
    baseBranch: stagingBranch,
    baseCommit: raw.baseCommit as string,
    install: text(raw.install, "install", false),
    check: text(raw.check, "check")!,
    dev,
    ...(preview ? { preview } : {}),
    git,
    builder: raw.builder as Agent,
    reviewer: raw.reviewer as Agent,
    resolver: (raw.resolver as Agent | undefined) ?? "claude",
    repairs: repairs as number,
    ...(raw.publish === false ? { publish: false } : {}),
  };
  return { job, pack: text(raw.pack, "pack")! };
};

// A project's development keys, which ctrl stores per project on each machine and the runner
// sets in the run's sandbox for every command. They never take a name the runner's own secrets or
// settings use, so a project value can never replace one of those.
export const runnerSecretNames = ["CLAUDE_CODE_OAUTH_TOKEN", "CODEX_AUTH_JSON", "GITHUB_TOKEN"];
const runnerSet = new Set([
  ...runnerSecretNames,
  "HOME",
  "PATH",
  "NX_BASE",
  "NX_PARALLEL",
  "VITEST_MAX_WORKERS",
]);
export const isReservedEnvName = (name: string) => runnerSet.has(name) || name.startsWith("OR_");

// The project's values as the runner gets them: a JSON object of names and values, without any
// reserved name. Anything else is no values.
export const projectEnv = (json: string | undefined): Record<string, string> => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json || "{}");
  } catch {
    return {};
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
  return Object.fromEntries(
    Object.entries(parsed).filter(
      (entry): entry is [string, string] =>
        typeof entry[1] === "string" &&
        /^[A-Za-z_][A-Za-z0-9_]*$/.test(entry[0]) &&
        !isReservedEnvName(entry[0]),
    ),
  );
};
