// The run's branch in the sandbox: merging staging from the pack the Run object fetched, the
// conflict markers a resolution must clear, and the questions the Run object asks about the
// branch's history. The sandbox never reaches GitHub; "GitHub" here is a bare repository the
// tests take packs from.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { git, sandbox } from "./sandbox.ts";

const identity = ["--git-name", "Ada Dev", "--git-email", "ada@example.test"];

const branch = "or/TD-05";

describe("the run's branch", () => {
  let box: ReturnType<typeof sandbox>;
  let base: string;
  let candidate: string;

  // Commits a file in the checkout, as the runner does.
  const change = (file: string, message = file) => {
    writeFileSync(join(box.repo, file), file);
    return box.run(["commit"], message).result.commit as string;
  };

  beforeEach(() => {
    box = sandbox();
    const project = box.project();
    base = project.base;
    box.run(["checkout", "--branch", branch, "--base", base, ...identity], project.pack);
    candidate = change("feature.txt", "Add the feature");
  });
  afterEach(() => box.cleanup());

  it("packs the run's commits since the base, which a repository holding the base takes", () => {
    const pack = box.runRaw(["pack", "--base", base, "--commit", candidate]);
    expect(pack.status, pack.error).toBe(0);
    const other = join(box.root, "other.git");
    git(box.root, "clone", "-q", "--bare", box.github, other);
    execFileSync("git", ["index-pack", "--stdin"], { cwd: other, input: pack.stdout });
    expect(git(other, "cat-file", "-t", candidate)).toBe("commit");
    expect(git(other, "rev-parse", `${candidate}^`)).toBe(base);
  });

  it("says which commits are in a commit, leaving out ones it does not have", () => {
    const later = change("later.txt");
    const unknown = "0".repeat(40);
    expect(
      box.run(["contained", "--commit", candidate], `${later}\n${base}\n${unknown}\n`).result,
    ).toEqual({
      commits: [base],
    });
    expect(box.run(["contained", "--commit", later], `${candidate}\n`).result).toEqual({
      commits: [candidate],
    });
  });

  it("reports its commit and its uncommitted changes", () => {
    expect(box.run(["status"]).result).toEqual({ head: candidate, changes: "" });
    writeFileSync(join(box.repo, "late.txt"), "x");
    expect(box.run(["status"]).result).toEqual({ head: candidate, changes: "?? late.txt" });
  });

  it("names the commits a builder turn added, those not published, and a rewind counts as moved", () => {
    const added = change("own.txt");
    expect(box.run(["head"]).result).toEqual({ commit: added });
    expect(box.run(["moved", "--from", candidate]).result).toEqual({
      head: added,
      moved: true,
      commits: [added],
    });
    expect(box.run(["moved", "--from", base, "--published", candidate]).result).toEqual({
      head: added,
      moved: true,
      commits: [candidate, added],
      unpublished: [added],
    });
    expect(box.run(["moved", "--from", added]).result).toMatchObject({ moved: false });
    git(box.repo, "reset", "-q", "--hard", base);
    expect(box.run(["moved", "--from", candidate]).result).toEqual({
      head: base,
      moved: true,
      commits: [],
    });
  });

  describe("conflicts with staging", () => {
    // Staging on "GitHub", with `files` changed on top of the run's base.
    const staging = (files: Record<string, string>) => {
      const clone = join(box.root, "staging-clone");
      rmSync(clone, { recursive: true, force: true });
      git(box.root, "clone", "-q", box.github, clone);
      git(clone, "checkout", "-q", "-B", "staging", base);
      for (const [path, content] of Object.entries(files))
        writeFileSync(join(clone, path), content);
      git(clone, "add", "-A");
      git(clone, "commit", "-q", "-m", "staging moves on");
      git(clone, "push", "-q", "origin", "staging", "--force");
      return git(clone, "rev-parse", "HEAD");
    };
    // Staging's commits since the base, handed over as the Run object fetched them.
    const bring = () => {
      const tip = git(box.github, "rev-parse", "refs/heads/staging");
      return box.run(["bring-in", "--tip", tip], box.packFrom(base, tip));
    };

    it("refuses a pack that does not hold staging's commit", () => {
      const refused = box.run(["bring-in", "--tip", "1".repeat(40)], Buffer.alloc(0));
      expect(refused.status).toBe(1);
      expect(refused.error).toContain("does not hold its commit 1111111");
    });

    it("merges staging in without committing and leaves the conflict markers", () => {
      writeFileSync(join(box.repo, "README.md"), "# Mine\n");
      const mine = box.run(["commit"], "Edit the heading").result.commit as string;
      const tip = staging({ "README.md": "# Theirs\n" });
      const brought = bring();
      expect(brought.result).toEqual({ state: "conflicted", base: tip, files: ["README.md"] });
      expect(git(box.repo, "rev-parse", "HEAD")).toBe(mine);
      // The markers are left in the checkout, and the files with them are found.
      expect(box.run(["markers"], "README.md\nfeature.txt\n").result).toEqual({
        files: ["README.md"],
      });
      writeFileSync(join(box.repo, "README.md"), "# Mine and theirs\n");
      expect(box.run(["markers"], "README.md\n").result).toEqual({ files: [] });
      // The runner commits the resolution as the merge commit of both sides.
      const merge = box.run(["commit"], "Merge staging").result.commit as string;
      expect(git(box.repo, "rev-parse", `${merge}^1`, `${merge}^2`).split("\n")).toEqual([
        mine,
        tip,
      ]);
    });

    it("finds markers of the size a file's conflict-marker-size sets", () => {
      writeFileSync(join(box.repo, ".gitattributes"), "README.md conflict-marker-size=12\n");
      writeFileSync(join(box.repo, "README.md"), "# Mine\n");
      box.run(["commit"], "Edit the heading");
      staging({ "README.md": "# Theirs\n" });
      expect(bring().result).toMatchObject({ state: "conflicted", files: ["README.md"] });
      expect(box.run(["markers"], "README.md\n").result).toEqual({ files: ["README.md"] });
      writeFileSync(join(box.repo, "README.md"), "# Both\n");
      expect(box.run(["markers"], "README.md\n").result).toEqual({ files: [] });
    });

    it("finds markers in a file with diffs off, and resolves a deletion and a quoted name", () => {
      writeFileSync(
        join(box.repo, ".gitattributes"),
        "generated.txt -diff conflict-marker-size=12\n",
      );
      for (const file of ["generated.txt", "removed.txt", "café.txt"]) {
        writeFileSync(join(box.repo, file), "base\n");
      }
      box.run(["commit"], "Add files");
      git(box.repo, "push", "-q", box.github, "HEAD:refs/heads/staging");
      const clone = join(box.root, "staging-clone");
      rmSync(clone, { recursive: true, force: true });
      git(box.root, "clone", "-q", "-b", "staging", box.github, clone);
      for (const file of ["generated.txt", "removed.txt", "café.txt"]) {
        writeFileSync(join(clone, file), "theirs\n");
      }
      git(clone, "add", "-A");
      git(clone, "commit", "-q", "-m", "staging edits");
      git(clone, "push", "-q", "origin", "staging");
      git(box.repo, "rm", "-q", "removed.txt");
      writeFileSync(join(box.repo, "generated.txt"), "mine\n");
      writeFileSync(join(box.repo, "café.txt"), "mine\n");
      box.run(["commit"], "Mine");
      const brought = bring().result as { state: string; files: string[] };
      expect(brought.state).toBe("conflicted");
      expect(brought.files.toSorted()).toEqual(["café.txt", "generated.txt", "removed.txt"]);
      const all = brought.files.join("\n");
      expect(box.run(["markers"], all).result).toEqual({ files: ["café.txt", "generated.txt"] });
      // The deletion kept with git rm, the others resolved.
      git(box.repo, "rm", "-q", "-f", "removed.txt");
      writeFileSync(join(box.repo, "generated.txt"), "both\n");
      writeFileSync(join(box.repo, "café.txt"), "both\n");
      expect(box.run(["markers"], all).result).toEqual({ files: [] });
      expect(box.run(["commit"], "Merge staging").status).toBe(0);
    });

    it("finds a standalone separator or ancestor marker, and skips a symlink to a directory", () => {
      mkdirSync(join(box.repo, "a"));
      mkdirSync(join(box.repo, "b"));
      writeFileSync(join(box.repo, "a/x"), "x");
      writeFileSync(join(box.repo, "b/x"), "x");
      writeFileSync(join(box.repo, "notes.txt"), "one\n=======\ntwo\n");
      writeFileSync(join(box.repo, "merged.txt"), "one\n||||||| base\ntwo\n");
      symlinkSync("a", join(box.repo, "current"));
      expect(box.run(["markers"], "notes.txt\nmerged.txt\ncurrent\ngone.txt\n").result).toEqual({
        files: ["notes.txt", "merged.txt"],
      });
    });

    it("leaves a heading underline that either side already had, but not an extra separator", () => {
      writeFileSync(join(box.repo, "doc.md"), "Title\n=======\n\ntext\n");
      box.run(["commit"], "Add the doc");
      staging({ "doc.md": "Title\n=======\n\ntheirs\n" });
      writeFileSync(join(box.repo, "doc.md"), "Title\n=======\n\nmine\n");
      box.run(["commit"], "Mine");
      expect(bring().result).toMatchObject({ state: "conflicted", files: ["doc.md"] });
      writeFileSync(join(box.repo, "doc.md"), "Title\n=======\n\nboth\n");
      expect(box.run(["markers"], "doc.md\n").result).toEqual({ files: [] });
      writeFileSync(join(box.repo, "doc.md"), "Title\n=======\n\nmine\n=======\ntheirs\n");
      expect(box.run(["markers"], "doc.md\n").result).toEqual({ files: ["doc.md"] });
    });

    it("checks a leftover separator against the lines each side had, not their count", () => {
      writeFileSync(join(box.repo, "doc.md"), "Intro\n\ntext\n");
      box.run(["commit"], "Add the doc");
      staging({ "doc.md": "Intro\n\nTheirs\n=======\ntheirs body\n" });
      writeFileSync(join(box.repo, "doc.md"), "Intro\n\nMine\n=======\nmine body\n");
      box.run(["commit"], "Mine");
      expect(bring().result).toMatchObject({ state: "conflicted", files: ["doc.md"] });
      // Both sides' own headings kept: nothing is left over.
      writeFileSync(
        join(box.repo, "doc.md"),
        "Intro\n\nMine\n=======\nmine body\n\nTheirs\n=======\ntheirs body\n",
      );
      expect(box.run(["markers"], "doc.md\n").result).toEqual({ files: [] });
      // One heading kept as ATX, and a separator left behind between the bodies.
      writeFileSync(join(box.repo, "doc.md"), "Intro\n\n# Mine\nmine body\n=======\ntheirs body\n");
      expect(box.run(["markers"], "doc.md\n").result).toEqual({ files: ["doc.md"] });
    });

    it("finds a separator in a CRLF file, and one that a heading elsewhere does not cover", () => {
      writeFileSync(join(box.repo, "crlf.txt"), "one\r\ntwo\r\n");
      writeFileSync(join(box.repo, "notes.md"), "Notes\n=======\n\nline\n");
      box.run(["commit"], "Add files");
      staging({ "crlf.txt": "one\r\ntheirs\r\n", "notes.md": "Notes\n=======\n\nStaging text\n" });
      writeFileSync(join(box.repo, "crlf.txt"), "one\r\nmine\r\n");
      writeFileSync(join(box.repo, "notes.md"), "Notes\n=======\n\nNotes\n");
      box.run(["commit"], "Mine");
      bring();
      writeFileSync(join(box.repo, "crlf.txt"), "one\r\nmine\r\n=======\r\ntheirs\r\n");
      // The plain Notes the PR wrote, then a leftover separator, beside the heading's own.
      writeFileSync(join(box.repo, "notes.md"), "Notes\n=======\n\nNotes\n=======\nStaging text\n");
      expect(box.run(["markers"], "crlf.txt\nnotes.md\n").result).toEqual({
        files: ["crlf.txt", "notes.md"],
      });
    });

    it("holds the builder tab with a mark while a resolution runs", () => {
      expect(box.run(["hold-builder"]).status).toBe(0);
      expect(existsSync(join(box.ws, "resolving"))).toBe(true);
      expect(box.run(["release-builder"]).status).toBe(0);
      expect(existsSync(join(box.ws, "resolving"))).toBe(false);
    });

    it("merges a clean staging for the runner to commit, and leaves a branch that has it alone", () => {
      const tip = staging({ "other.txt": "staging\n" });
      expect(bring().result).toEqual({ state: "clean", base: tip, files: [] });
      const merge = box.run(["commit"], "Merge staging");
      expect(merge.result.changed).toBe(true);
      expect(git(box.repo, "log", "-1", "--format=%P", "HEAD").split(" ")).toHaveLength(2);
      expect(bring().result).toEqual({ state: "up-to-date", base: tip, files: [] });
    });

    it("refuses to merge into a checkout with changes", () => {
      staging({ "other.txt": "staging\n" });
      writeFileSync(join(box.repo, "stray.txt"), "x");
      const refused = bring();
      expect(refused.status).toBe(1);
      expect(refused.error).toContain("The checkout has changes that are not committed");
    });
  });
});
