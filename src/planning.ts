import { CommandError, run } from "./process.ts";
import { noteIssue, recordStep } from "./telemetry.ts";
import { projectSlug, resolveProject, type Project } from "./projects.ts";

const draftFields = new Set([
  "title",
  "type",
  "project",
  "goal",
  "scope",
  "preview",
  "references",
  "acceptanceCriteria",
  "priority",
  "parent",
  "blockedBy",
]);
const issueTypes = new Set(["feature", "epic", "task", "bug", "chore"]);
const issueId = /^[a-zA-Z0-9][a-zA-Z0-9_-]*-[a-zA-Z0-9]+(?:\.[0-9]+)*$/;

const requiredText = (value: unknown, field: string): string => {
  if (typeof value !== "string" || !value.trim() || value.includes("\0")) {
    throw new Error(`${field} must be non-empty text.`);
  }
  return value.trim();
};

const singleLine = (value: unknown, field: string): string => {
  const text = requiredText(value, field);
  if (/[\r\n]/.test(text)) throw new Error(`${field} must be one line.`);
  return text;
};

const textList = (value: unknown, field: string): string[] => {
  if (!Array.isArray(value)) throw new Error(`${field} must be an array.`);
  return value.map((item, index) => singleLine(item, `${field}[${index}]`));
};

const parseDraft = (input: string) => {
  let value: unknown;
  try {
    value = JSON.parse(input);
  } catch (error) {
    throw new Error(`Invalid draft JSON: ${(error as Error).message}`);
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("A draft must be a JSON object.");
  }
  const draft = value as Record<string, unknown>;
  for (const field of Object.keys(draft)) {
    if (!draftFields.has(field)) throw new Error(`Unknown draft field: ${field}.`);
  }

  const title = singleLine(draft.title, "title");
  const type = draft.type === undefined ? "feature" : requiredText(draft.type, "type");
  if (!issueTypes.has(type)) throw new Error(`Unsupported draft type: ${type}.`);
  const project = requiredText(draft.project, "project");
  if (!projectSlug.test(project)) throw new Error("project must be a lowercase project slug.");
  const goal = requiredText(draft.goal, "goal");
  const scope = requiredText(draft.scope, "scope");
  const preview = draft.preview === undefined ? undefined : requiredText(draft.preview, "preview");
  const references =
    draft.references === undefined ? undefined : requiredText(draft.references, "references");
  const acceptanceCriteria = textList(draft.acceptanceCriteria, "acceptanceCriteria");
  if (acceptanceCriteria.length === 0) throw new Error("Add at least one acceptance criterion.");
  const priority = draft.priority;
  if (
    priority !== undefined &&
    (typeof priority !== "number" || !Number.isInteger(priority) || priority < 0 || priority > 4)
  ) {
    throw new Error("priority must be an integer from 0 to 4.");
  }
  const parent = draft.parent === undefined ? undefined : singleLine(draft.parent, "parent");
  if (parent !== undefined && !issueId.test(parent)) throw new Error("parent must be a Beads ID.");
  const blockers = draft.blockedBy === undefined ? [] : textList(draft.blockedBy, "blockedBy");
  for (const blocker of blockers) {
    if (!issueId.test(blocker)) throw new Error(`Invalid blocker ID: ${blocker}.`);
    if (blocker === parent) throw new Error("A parent cannot also be a blocker.");
  }
  if (type === "epic" && (parent !== undefined || preview !== undefined)) {
    throw new Error("An epic cannot have a parent or a UI preview.");
  }

  const sections = [`## Goal\n${goal}`, `## Scope\n${scope}`];
  if (preview !== undefined) sections.push(`## Preview\n${preview}`);
  if (references !== undefined) sections.push(`## References\n${references}`);
  return {
    title,
    type,
    project,
    labels: preview === undefined ? [] : ["ui"],
    description: sections.join("\n\n"),
    acceptanceCriteria: acceptanceCriteria.map((item) => `- [ ] ${item}`).join("\n"),
    priority,
    parent,
    blockers: [...new Set(blockers)],
  };
};

// Issues are numbered per project, <prefix>-01, <prefix>-02, …, after the highest number in the
// store, closed issues included; Beads' own IDs are random hashes. Children keep Beads' <parent>.N.
const nextIssueId = (project: Project) => {
  const read = (args: string[]) =>
    run("bd", args, {
      cwd: project.cwd,
      env: project.env,
      what: `bd ${args.join(" ")}`,
    }).stdout.trim();
  const prefix = read(["config", "get", "issue_prefix"]);
  if (!/^[A-Za-z0-9]+$/.test(prefix)) {
    throw new Error(
      `${project.name} has no usable Beads issue_prefix (${JSON.stringify(prefix)}).`,
    );
  }
  const numbered = new RegExp(`^${prefix}-(\\d+)$`);
  const ids = (JSON.parse(read(["list", "--all", "--limit", "0", "--json"])) as { id: string }[])
    .map(({ id }) => numbered.exec(id)?.[1])
    .filter((n): n is string => n !== undefined)
    .map(Number);
  return `${prefix}-${String(Math.max(0, ...ids) + 1).padStart(2, "0")}`;
};

export const saveDraft = (input: string, env: NodeJS.ProcessEnv) => {
  const startMs = Date.now();
  const draft = parseDraft(input);
  // A top-level issue's ID is assigned before Beads creates it; a child's comes with the receipt.
  // From then on the issue is known, and an error is recorded against it.
  return createDraft(draft, env, startMs, (id) => noteIssue(draft.project, id));
};

const createDraft = (
  draft: ReturnType<typeof parseDraft>,
  env: NodeJS.ProcessEnv,
  startMs: number,
  assign: (id: string) => void,
) => {
  const project = resolveProject(draft.project, env);
  const args = [
    "create",
    "--json",
    `--title=${draft.title}`,
    `--type=${draft.type}`,
    "--status=open",
    `--description=${draft.description}`,
    `--acceptance=${draft.acceptanceCriteria}`,
  ];
  if (draft.labels.length > 0) args.push(`--labels=${draft.labels.join(",")}`);
  if (draft.priority !== undefined) args.push(`--priority=${draft.priority}`);
  if (draft.parent !== undefined) args.push(`--parent=${draft.parent}`, "--no-inherit-labels");
  else {
    const id = nextIssueId(project);
    assign(id);
    args.push(`--id=${id}`);
  }
  for (const blocker of draft.blockers) args.push(`--deps=blocked-by:${blocker}`);

  // Beads writes the issue and its relationships in the same transaction.
  const result = run("bd", args, {
    cwd: project.cwd,
    env: project.env,
    allowFailure: true,
  });
  if (result.status !== 0) {
    const detail = result.stderr.trim() || result.stdout.trim();
    throw new CommandError(
      `Beads could not confirm creation of ${JSON.stringify(draft.title)} in ${project.name}: ${detail}\nCheck the issue list before retrying.`,
      result.stdout,
      result.stderr,
    );
  }

  let receipt: { id?: unknown } | null = null;
  try {
    receipt = JSON.parse(result.stdout);
  } catch {
    // A lost receipt leaves the outcome unknown. The caller can look up the title.
  }
  if (typeof receipt?.id !== "string" || !receipt.id) {
    throw new Error(
      `Beads returned no issue ID. Look up ${JSON.stringify(draft.title)} before retrying.`,
    );
  }
  assign(receipt.id);
  recordStep(env, project.name, receipt.id, "draft", startMs, { "or.issue.title": draft.title });
  return {
    project: project.name,
    id: receipt.id,
    status: "open",
    acceptanceCriteria: draft.acceptanceCriteria,
  };
};
