import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { approve as approveCommand } from "../src/commands/approve.ts";
import { draft as draftCommand } from "../src/commands/draft.ts";
import { runCtrl } from "./fixtures/in-process.ts";

const brief = {
  project: "todo-app",
  goal: "Track when work finished.",
  scope: "Store and show the completion time.",
  acceptanceCriteria: ["Completing a task stores its completion time."],
};

// Each case runs several real bd commands, which can exceed the 5 s default.
describe("ctrl approve", { timeout: 120_000 }, () => {
  let root: string;
  let store: string;
  let env: NodeJS.ProcessEnv;

  const run = (args: string[], input?: string) =>
    runCtrl({ draft: draftCommand, approve: approveCommand }, args, { cwd: root, env, input });

  const bd = (args: string[]) => {
    const result = spawnSync("bd", args, { cwd: store, env, encoding: "utf8" });
    expect(result.status, result.stderr).toBe(0);
    return result.stdout;
  };

  const draft = async (data: object) => {
    const result = await run(["draft", "-"], JSON.stringify({ ...brief, ...data }));
    expect(result.status, result.stderr).toBe(0);
    return JSON.parse(result.stdout).id as string;
  };

  const issue = (id: string) =>
    JSON.parse(bd(["show", id, "--json"]))[0] as {
      labels?: string[] | null;
      metadata?: Record<string, string> | null;
    };

  const approve = (id: string, answer = "y\n") => run(["approve", "todo-app", id], answer);

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), "ctrl-approve-"));
    store = join(root, "todo-app");
    mkdirSync(join(root, "home"));
    mkdirSync(store);
    env = {
      PATH: process.env.PATH,
      HOME: join(root, "home"),
      XDG_STATE_HOME: join(root, "state"),
      GIT_CONFIG_NOSYSTEM: "1",
      // The project is found as the folder with a store in this root.
      OR_PROJECT_ROOTS: root,
      DO_NOT_TRACK: "1",
    };
    expect(spawnSync("git", ["init", "-q"], { cwd: store, env }).status).toBe(0);
    bd(["init", "--prefix=todo", "--skip-hooks", "--skip-agents", "--quiet"]);
  }, 30_000);

  afterAll(() => {
    if (root) rmSync(root, { recursive: true, force: true });
  });

  it("shows the brief, records the approval on confirmation, and reports it unchanged later", async () => {
    const id = await draft({ title: "Record completion time" });
    const first = await approve(id);
    expect(first.status, first.stderr).toBe(0);
    expect(first.stdout).toContain(`${id} · feature · Record completion time (new)`);
    expect(first.stdout).toContain("- [ ] Completing a task stores its completion time.");
    expect(first.stdout).toContain(`Approve 1 issue (${id})? [y/N]`);
    expect(first.stdout).toContain("Approved 1 issue.");
    const approved = issue(id);
    expect(approved.labels).toContain("approved");
    expect(approved.metadata?.approval_fingerprint).toMatch(/^[0-9a-f]{64}$/);
    expect(approved.metadata?.approved_at).toMatch(/^\d{4}-\d{2}-\d{2}T/);

    const again = await approve(id, "");
    expect(again.status).toBe(0);
    expect(again.stdout).toContain("(approved, unchanged)");
    expect(again.stdout).toContain("Already approved and unchanged.");
  });

  it("writes nothing when the user declines or input ends", async () => {
    const id = await draft({ title: "Show overdue tasks" });
    for (const answer of ["n\n", ""]) {
      const result = await approve(id, answer);
      expect(result.status).toBe(1);
      expect(result.stdout).toContain("Not approved.");
    }
    expect(issue(id).labels ?? []).not.toContain("approved");
    expect(issue(id).metadata?.approval_fingerprint).toBeUndefined();
  });

  it("approves without asking with --yes", async () => {
    const id = await draft({ title: "Sort tasks by due date" });
    const result = await run(["approve", "todo-app", id, "--yes"], "");
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain(`Approve 1 issue (${id})? yes (--yes)`);
    expect(result.stdout).toContain("Approved 1 issue.");
    expect(issue(id).labels).toContain("approved");
  });

  it("approves an epic and its open children with one confirmation", async () => {
    const epic = await draft({ title: "Share todo lists", type: "epic" });
    const api = await draft({ title: "Add the membership API", parent: epic });
    const dialog = await draft({
      title: "Add the Invite dialog",
      parent: epic,
      blockedBy: [api],
      preview: "Open a list and invite an email.",
    });
    const dropped = await draft({ title: "Add invite emails", parent: epic });
    bd(["close", dropped]);

    const result = await approve(epic);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain(`ui: yes · parent: ${epic} · blocked by: ${api}`);
    expect(result.stdout).toContain(`Skipped, not open: ${dropped} (closed)`);
    expect(result.stdout).toContain(`Approve 3 issues (${epic}, ${api}, ${dialog})? [y/N]`);
    for (const id of [epic, api, dialog]) expect(issue(id).labels).toContain("approved");
    expect(issue(dropped).labels ?? []).not.toContain("approved");
  });

  it("asks again only for children that changed or were added after approval", async () => {
    const epic = await draft({ title: "Tag tasks", type: "epic" });
    const model = await draft({ title: "Store tags", parent: epic });
    const filter = await draft({ title: "Filter by tag", parent: epic });
    expect((await approve(epic)).status).toBe(0);
    const approvedAt = issue(model).metadata?.approved_at;

    bd(["update", filter, "--acceptance=- [ ] Filtering by a tag hides other tasks."]);
    const added = await draft({ title: "Rename tags", parent: epic });
    const result = await approve(epic);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain(`${model} · feature · Store tags (approved, unchanged)`);
    expect(result.stdout).toContain(`${filter} · feature · Filter by tag (changed since approval)`);
    expect(result.stdout).toContain(`${added} · feature · Rename tags (new)`);
    expect(result.stdout).toContain(`Approve 2 issues (${filter}, ${added})? [y/N]`);
    expect(issue(model).metadata?.approved_at).toBe(approvedAt);
  });

  it("refuses an issue that is not open and reports an unknown issue", async () => {
    const id = await draft({ title: "Archive old tasks" });
    bd(["close", id]);
    const closed = await approve(id);
    expect(closed.status).toBe(1);
    expect(closed.stderr).toContain(`ctrl: ${id} is closed. Only open issues can be approved.`);

    const unknown = await approve("todo-missing");
    expect(unknown.status).toBe(1);
    expect(unknown.stderr).toMatch(/^ctrl: bd show failed/);
  });
});
