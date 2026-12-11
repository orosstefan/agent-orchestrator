import { createHash } from "node:crypto";
import { bd, type Project } from "./projects.ts";
import { tracedSync } from "./telemetry.ts";

type Dependency = { id: string; dependency_type?: string };
export type Issue = {
  id: string;
  title: string;
  issue_type: string;
  status: string;
  description?: string;
  acceptance_criteria?: string;
  labels?: string[] | null;
  parent?: string | null;
  dependencies?: Dependency[] | null;
  metadata?: Record<string, unknown> | null;
};
export type ApprovalStatus = "approved" | "stale" | "none";

const blockers = (issue: Issue) =>
  (issue.dependencies ?? [])
    .filter((dependency) => dependency.dependency_type === "blocks")
    .map((dependency) => dependency.id)
    .sort();

const isUi = (issue: Issue) => (issue.labels ?? []).includes("ui");

// Covers what the user reviews. Any change to these fields makes an approval stale.
export const fingerprint = (issue: Issue) =>
  createHash("sha256")
    .update(
      JSON.stringify([
        issue.title,
        issue.issue_type,
        issue.description ?? "",
        issue.acceptance_criteria ?? "",
        isUi(issue),
        issue.parent ?? null,
        blockers(issue),
      ]),
    )
    .digest("hex");

export const approvalStatus = (issue: Issue): ApprovalStatus => {
  const approved = issue.metadata?.approval_fingerprint;
  if (typeof approved !== "string") return "none";
  return approved === fingerprint(issue) ? "approved" : "stale";
};

const show = (project: Project, ids: string[]) =>
  ids.length === 0 ? [] : (JSON.parse(bd(project, ["show", ...ids, "--json"])) as Issue[]);

const summarize = (issue: Issue, note: string) => {
  const parent = issue.parent ?? "none";
  const blockedBy = blockers(issue).join(", ") || "none";
  return [
    `${issue.id} · ${issue.issue_type} · ${issue.title} (${note})`,
    indent(issue.description ?? ""),
    indent(issue.acceptance_criteria ?? "(no acceptance criteria)"),
    `  ui: ${isUi(issue) ? "yes" : "no"} · parent: ${parent} · blocked by: ${blockedBy}`,
  ].join("\n");
};

const indent = (text: string) =>
  text
    .split("\n")
    .map((line) => (line ? `  ${line}` : line))
    .join("\n");

const notes: Record<ApprovalStatus, string> = {
  none: "new",
  stale: "changed since approval",
  approved: "approved, unchanged",
};

export type ApprovalPlan = { review: string; pending: Issue[] };

// Collects the issue, or an epic and its children, and what still needs approval.
export const planApproval = (project: Project, id: string): ApprovalPlan => {
  const [target] = show(project, [id]);
  if (target.status !== "open") {
    throw new Error(`${id} is ${target.status}. Only open issues can be approved.`);
  }
  let issues = [target];
  const skipped: string[] = [];
  if (target.issue_type === "epic") {
    const children = JSON.parse(
      bd(project, ["list", "--parent", id, "--all", "--json"]),
    ) as Issue[];
    const open = children.filter((child) => child.status === "open").map((child) => child.id);
    for (const child of children) {
      if (child.status !== "open") skipped.push(`${child.id} (${child.status})`);
    }
    issues = [target, ...show(project, open.sort())];
  }
  const sections = issues.map((issue) => summarize(issue, notes[approvalStatus(issue)]));
  if (skipped.length > 0) sections.push(`Skipped, not open: ${skipped.join(", ")}`);
  return {
    review: `Project ${project.name}\n\n${sections.join("\n\n")}`,
    pending: issues.filter((issue) => approvalStatus(issue) !== "approved"),
  };
};

// Each issue's span runs from `startMs`, when the approval began, through its own update.
export const recordApproval = (
  project: Project,
  issues: Issue[],
  startMs = Date.now(),
  now = new Date(),
) => {
  for (const issue of issues) {
    const step = { project: project.name, issue: issue.id, name: "approve", startMs };
    tracedSync(project.env, step, () =>
      bd(project, [
        "update",
        issue.id,
        "--add-label=approved",
        `--set-metadata=approval_fingerprint=${fingerprint(issue)}`,
        `--set-metadata=approved_at=${now.toISOString()}`,
      ]),
    );
  }
};
