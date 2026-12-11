import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { draft as draftCommand } from "../src/commands/draft.ts";
import { runCtrl } from "./fixtures/in-process.ts";

const sample = {
  title: "Filter saved items by status",
  project: "reading-list",
  goal: "Find unread items quickly.",
  scope: "Add an All / Unread filter and preserve the existing order.",
  acceptanceCriteria: ["Unread shows only unread items.", "All restores the original list."],
};

// Each case runs several real bd commands, which can exceed the 5 s default.
describe("ctrl draft", { timeout: 120_000 }, () => {
  let root: string;
  let env: NodeJS.ProcessEnv;
  const stores: Record<string, string> = {};

  const run = (command: string, args: string[], input?: string, cwd = root) => {
    const result = spawnSync(command, args, {
      cwd,
      env,
      input,
      encoding: "utf8",
      timeout: 120_000,
    });
    if (result.error) throw result.error;
    return result;
  };

  const bd = (project: string, args: string[]) => {
    const result = run("bd", args, undefined, stores[project]);
    expect(result.status, result.stderr || result.stdout).toBe(0);
    return result.stdout;
  };

  const issues = (project: string) =>
    (JSON.parse(bd(project, ["list", "--all", "--json"])) as { id: string; title: string }[]).map(
      ({ id, title }) => ({ id, title }),
    );

  const draft = async (data: object) => {
    const result = await runCtrl({ draft: draftCommand }, ["draft", "-"], {
      cwd: root,
      env,
      input: JSON.stringify(data),
    });
    expect(result.status, result.stderr).toBe(0);
    return JSON.parse(result.stdout) as { project: string; id: string; status: string };
  };

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), "ctrl-planning-"));
    const home = join(root, "home");
    mkdirSync(home);
    env = {
      PATH: process.env.PATH,
      HOME: home,
      XDG_STATE_HOME: join(home, ".state"),
      XDG_CONFIG_HOME: join(home, ".config"),
      GIT_CONFIG_NOSYSTEM: "1",
      OR_PROJECT_ROOTS: root,
      DO_NOT_TRACK: "1",
    };
    for (const [project, prefix] of [
      ["reading-list", "read"],
      ["photo-album", "photo"],
    ]) {
      stores[project] = join(root, project);
      mkdirSync(stores[project]);
      const git = run("git", ["init", "-q"], undefined, stores[project]);
      expect(git.status, git.stderr).toBe(0);
      bd(project, ["init", `--prefix=${prefix}`, "--skip-hooks", "--skip-agents", "--quiet"]);
    }
    // A folder with no store is no project.
    mkdirSync(join(root, "no-store"));
  }, 60_000);

  afterAll(() => {
    if (root) rmSync(root, { recursive: true, force: true });
  });

  it("saves the brief and acceptance criteria as an unapproved issue in the named project's store", async () => {
    const file = join(root, "draft file.json");
    writeFileSync(file, JSON.stringify(sample));
    const photosBefore = issues("photo-album");
    const result = await runCtrl({ draft: draftCommand }, ["draft", "draft file.json"], {
      cwd: root,
      env,
    });
    expect(result.status, result.stderr).toBe(0);
    const receipt = JSON.parse(result.stdout);
    const [issue] = JSON.parse(bd("reading-list", ["show", receipt.id, "--json"]));
    expect(issue).toMatchObject({
      title: sample.title,
      issue_type: "feature",
      description: `## Goal\n${sample.goal}\n\n## Scope\n${sample.scope}`,
      acceptance_criteria:
        "- [ ] Unread shows only unread items.\n- [ ] All restores the original list.",
      status: "open",
    });
    expect(issue.labels ?? []).toEqual([]);
    expect(receipt).toEqual({
      project: "reading-list",
      id: issue.id,
      status: "open",
      acceptanceCriteria: issue.acceptance_criteria,
    });
    expect(issue.id).toMatch(/^read-/);
    expect(issues("photo-album")).toEqual(photosBefore);
    expect(JSON.parse(bd("reading-list", ["ready", "--label=approved", "--json"]))).toEqual([]);
  });

  it("routes each draft to its own project's store", async () => {
    const photo = await draft({ ...sample, project: "photo-album", title: "Tag photos by place" });
    const reading = await draft({ ...sample, title: "Archive read items" });
    expect(photo).toMatchObject({ project: "photo-album", id: expect.stringMatching(/^photo-/) });
    expect(reading).toMatchObject({ project: "reading-list", id: expect.stringMatching(/^read-/) });
    expect(issues("photo-album").map(({ title }) => title)).toContain("Tag photos by place");
    expect(issues("photo-album").map(({ title }) => title)).not.toContain("Archive read items");
    expect(issues("reading-list").map(({ title }) => title)).not.toContain("Tag photos by place");
  });

  it("keeps native parent and blocker edges distinct and adds ui only where needed", async () => {
    const epic = await draft({ ...sample, type: "epic", title: "Share saved lists" });
    bd("reading-list", ["update", epic.id, "--add-label=approved"]);
    const api = await draft({ ...sample, title: "Add the sharing API", parent: epic.id });
    const permissions = await draft({ ...sample, title: "Add sharing permissions" });
    const ui = await draft({
      ...sample,
      title: "Add the sharing dialog",
      parent: epic.id,
      blockedBy: [api.id, permissions.id, api.id],
      preview: "Open a saved list and select Share.",
      references: "Saved lists design",
      priority: 1,
    });
    const [issue] = JSON.parse(bd("reading-list", ["show", ui.id, "--json"]));
    expect(issue.labels).toEqual(["ui"]);
    expect(issue.priority).toBe(1);
    expect(issue.description).toContain(
      "\n\n## Preview\nOpen a saved list and select Share.\n\n## References\nSaved lists design",
    );
    expect(issue.dependencies).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: epic.id, dependency_type: "parent-child" }),
        expect.objectContaining({ id: api.id, dependency_type: "blocks" }),
        expect.objectContaining({ id: permissions.id, dependency_type: "blocks" }),
      ]),
    );
    expect(issue.dependencies).toHaveLength(3);
    const [apiIssue] = JSON.parse(bd("reading-list", ["show", api.id, "--json"]));
    expect(apiIssue.labels ?? []).toEqual([]);
  });

  it("rejects invalid input and unresolvable projects before writing to any store", async () => {
    const before = { reading: issues("reading-list"), photo: issues("photo-album") };
    const cases: [string, RegExp, NodeJS.ProcessEnv?][] = [
      ["{", /Invalid draft JSON/],
      [JSON.stringify({ ...sample, acceptanceCriteria: [] }), /criterion/],
      [JSON.stringify({ ...sample, project: "wrong,approved" }), /project slug/],
      [JSON.stringify({ ...sample, status: "approved" }), /Unknown draft field/],
      [JSON.stringify({ ...sample, project: "garden" }), /Unknown project garden.*photo-album/],
      [JSON.stringify({ ...sample, project: "no-store" }), /Unknown project no-store/],
      [
        JSON.stringify(sample),
        /Unknown project reading-list\. Known projects: none, in .*missing/,
        { OR_PROJECT_ROOTS: join(root, "missing") },
      ],
    ];
    for (const [input, message, overrides] of cases) {
      const result = await runCtrl({ draft: draftCommand }, ["draft", "-"], {
        cwd: root,
        env: { ...env, ...overrides },
        input,
      });
      expect(result.status, input).toBe(1);
      expect(result.stderr).toMatch(/^ctrl: /);
      expect(result.stderr).toMatch(message);
      expect(result.stdout).toBe("");
    }
    expect({ reading: issues("reading-list"), photo: issues("photo-album") }).toEqual(before);
  });

  it("numbers issues per project after the highest number, and children under their parent", async () => {
    const ids = (project: string) => issues(project).map(({ id }) => id);
    const highest = (project: string) =>
      Math.max(0, ...ids(project).map((id) => Number(/^\w+-(\d+)$/.exec(id)?.[1] ?? 0)));
    const start = highest("reading-list");
    const first = await draft({ ...sample, title: "Numbered one" });
    const second = await draft({ ...sample, title: "Numbered two" });
    expect(first.id).toBe(`read-${String(start + 1).padStart(2, "0")}`);
    expect(second.id).toBe(`read-${String(start + 2).padStart(2, "0")}`);
    // A closed issue keeps its number taken.
    bd("reading-list", ["close", second.id]);
    expect((await draft({ ...sample, title: "Numbered three" })).id).toBe(
      `read-${String(start + 3).padStart(2, "0")}`,
    );
    const epic = await draft({ ...sample, type: "epic", title: "Numbered epic" });
    const child = await draft({ ...sample, title: "Numbered child", parent: epic.id });
    expect(child.id).toBe(`${epic.id}.1`);
    expect((await draft({ ...sample, project: "photo-album", title: "Other store" })).id).toMatch(
      /^photo-\d{2}$/,
    );
  });

  it("leaves no issue behind if Beads rejects a relationship", async () => {
    const epic = await draft({ ...sample, type: "epic", title: "Add export" });
    const before = issues("reading-list");
    const result = await runCtrl({ draft: draftCommand }, ["draft", "-"], {
      cwd: root,
      env,
      input: JSON.stringify({
        ...sample,
        title: "Add CSV export",
        parent: epic.id,
        blockedBy: ["read-missing"],
      }),
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("read-missing");
    expect(issues("reading-list")).toEqual(before);
  });
});
