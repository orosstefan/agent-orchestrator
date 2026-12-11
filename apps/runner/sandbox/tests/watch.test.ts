import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { git, sandbox } from "./sandbox.ts";

const identity = ["--git-name", "Ada Dev", "--git-email", "ada@example.test"];

describe("the watch after the PR opened", () => {
  let box: ReturnType<typeof sandbox>;
  let published: string;

  // The person's turns so far, which the watch starts counting from.
  const turns = () => {
    const file = join(box.ws, "agents/builder/person-turns");
    return existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean).length : 0;
  };
  const watch = (...extra: string[]) =>
    box.start(["watch", "--commit", published, "--turns", String(turns()), ...extra]);
  // A turn the person typed in the builder tab ended, as or-agent counts it.
  const personTurn = () => {
    mkdirSync(join(box.ws, "agents/builder"), { recursive: true });
    writeFileSync(join(box.ws, "agents/builder/person-turns"), "2026-12-03T16:00:00Z\n", {
      flag: "a",
    });
  };
  // The PR's state, as the Run object passes it on from GitHub.
  let pr = { merged: false, conflicts: null as boolean | null };
  const passOn = (change: Partial<typeof pr>) => {
    pr = { ...pr, ...change };
    expect(box.run(["pr-state"], JSON.stringify(pr)).status).toBe(0);
  };
  const setState = (state: "merged") => passOn({ merged: state === "merged" });
  const setMergeable = (mergeable: "conflicting" | "mergeable") =>
    passOn({ conflicts: mergeable === "conflicting" });
  const stillWaiting = async (watching: ReturnType<typeof watch>) => {
    expect(await Promise.race([watching, new Promise((r) => setTimeout(r, 500, "waiting"))])).toBe(
      "waiting",
    );
  };

  beforeEach(() => {
    box = sandbox();
    const { base, pack } = box.project();
    expect(
      box.run(["checkout", "--branch", "or/TD-05", "--base", base, ...identity], pack).status,
    ).toBe(0);
    published = base;
    pr = { merged: false, conflicts: null };
  });
  afterEach(() => box.cleanup());

  it("ends as merged once the PR has merged", async () => {
    const watching = watch();
    await stillWaiting(watching);
    setState("merged");
    expect(await watching).toEqual({ status: 0, result: { outcome: "merged" }, error: "" });
  });

  it("ends as conflict once, in the same call that checks the merge, and not again when told", async () => {
    setMergeable("conflicting");
    expect(await watch()).toEqual({ status: 0, result: { outcome: "conflict" }, error: "" });
    // Told it already reported the conflict, the watch carries on until the merge.
    const watching = watch("--conflicting");
    await stillWaiting(watching);
    setState("merged");
    expect((await watching).result).toEqual({ outcome: "merged" });
  });

  it("says a conflict came after the PR was seen mergeable", async () => {
    setMergeable("mergeable");
    const watching = watch();
    await stillWaiting(watching);
    setMergeable("conflicting");
    expect((await watching).result).toEqual({ outcome: "conflict", cleared: true });
  });

  it("reports a conflict again after the PR was clean in between", async () => {
    setMergeable("mergeable");
    const watching = watch("--conflicting");
    await stillWaiting(watching);
    setMergeable("conflicting");
    expect((await watching).result).toEqual({ outcome: "conflict", cleared: true });
  });

  it("ends as resolve when the runner passes on the person's answer", async () => {
    const watching = watch();
    await stillWaiting(watching);
    expect(box.run(["request-resolve"]).status).toBe(0);
    expect((await watching).result).toEqual({ outcome: "resolve" });
    // The request is used up.
    expect(existsSync(join(box.ws, "resolve-request"))).toBe(false);
  });

  it("counts turns that ended before it started, when told where to start from", async () => {
    personTurn();
    writeFileSync(join(box.repo, "feature.txt"), "hello\n");
    const watching = box.start(["watch", "--commit", published, "--turns", "0"]);
    expect((await watching).result).toMatchObject({ outcome: "edited" });
  });

  it("ends as edited after a person's turn that changed files, not one that changed none", async () => {
    personTurn();
    const watching = watch();
    personTurn();
    await stillWaiting(watching);
    writeFileSync(join(box.repo, "feature.txt"), "hello\n");
    personTurn();
    expect(await watching).toEqual({
      status: 0,
      result: { outcome: "edited", before: published },
      error: "",
    });
  });

  it("counts a turn that committed its changes as edited", async () => {
    const watching = watch();
    await stillWaiting(watching);
    mkdirSync(join(box.ws, "agents/builder"), { recursive: true });
    writeFileSync(join(box.repo, "feature.txt"), "hello\n");
    git(box.repo, "add", "feature.txt");
    git(box.repo, "commit", "-q", "-m", "feature");
    personTurn();
    expect((await watching).result).toEqual({ outcome: "edited", before: published });
  });

  it("reports a turn that committed even when the PR has already merged", async () => {
    personTurn();
    const watching = watch();
    await stillWaiting(watching);
    git(box.repo, "commit", "-q", "--allow-empty", "-m", "by the builder");
    personTurn();
    setState("merged");
    const { result } = await watching;
    expect(result).toEqual({ outcome: "edited", before: published });
  });

  it("compares a turn with the commit recorded when it started, not with commits from the shell", async () => {
    const watching = watch();
    await stillWaiting(watching);
    git(box.repo, "commit", "-q", "--allow-empty", "-m", "from the shell");
    const shell = git(box.repo, "rev-parse", "HEAD");
    mkdirSync(join(box.ws, "agents/builder"), { recursive: true });
    writeFileSync(join(box.ws, "agents/builder/person-turn-starts"), `${shell}\n`);
    git(box.repo, "commit", "-q", "--allow-empty", "-m", "by the builder");
    personTurn();
    expect((await watching).result).toMatchObject({ outcome: "edited", before: shell });
  });
});
