import { describe, expect, it } from "vitest";
import { dispatch } from "../src/commands/dispatch.ts";
import { localRunnerFixture } from "./local-runner-fixture.ts";

// ctrl dispatch of an epic dispatches its ready children and lists the ones that wait.
describe("ctrl dispatch of an epic", { timeout: 60_000 }, () => {
  const t = localRunnerFixture({ dispatch });
  const { approve, ctrl, draft, issue, posted } = t;

  it("dispatches each ready child and lists the children that wait", async () => {
    const epic = await draft({ title: "Shared lists", type: "epic" });
    const api = await draft({ title: "Invitation API", parent: epic });
    const dialog = await draft({ title: "Invite dialog", parent: epic, blockedBy: [api] });
    await approve(epic);
    const result = await ctrl(["dispatch", "todo-app", epic]);
    expect(result.status, result.stderr).toBe(0);
    const output = JSON.parse(result.stdout);
    expect(output).toMatchObject({ project: "todo-app", epic });
    expect(output.runs.map((run: { issue: string }) => run.issue)).toEqual([api]);
    expect(output.waiting).toEqual([
      {
        issue: dialog,
        title: "Invite dialog",
        reason: `${dialog} is not ready; it is blocked by ${api}.`,
      },
    ]);
    expect(posted().map((r) => (r.body as { issue: string }).issue)).toEqual([api]);
    expect((posted()[0].body as { epic: unknown }).epic).toEqual({
      issue: epic,
      title: "Shared lists",
      description: expect.stringContaining("## Goal"),
      acceptance: expect.stringContaining("- [ ]"),
    });
    expect(issue(api).status).toBe("building");
    expect(issue(dialog).status).toBe("open");
  });

  it("refuses a child whose epic changed since approval", async () => {
    const epic = await draft({ title: "Task history", type: "epic" });
    const child = await draft({ title: "Store change times", parent: epic });
    await approve(epic);
    t.bd(["update", epic, "--title", "Task history, renamed"]);
    const result = await ctrl(["dispatch", "todo-app", child]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(
      `${child}'s epic ${epic} changed since it was approved. Run ctrl approve todo-app ${epic}.`,
    );
  });

  it("explains an epic with no child that can start", async () => {
    const epic = await draft({ title: "Unapproved epic", type: "epic" });
    await draft({ title: "Unapproved child", parent: epic });
    const result = await ctrl(["dispatch", "todo-app", epic]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`No child of the epic ${epic} can start.`);
    expect(result.stderr).toContain("is not approved");
  });
});
