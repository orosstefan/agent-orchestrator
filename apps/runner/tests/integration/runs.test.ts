// End-to-end runs through the real Worker, Workflow, Run object, and Docker sandbox, with fake
// agents and a fake GitHub. Run with `nx integration runner`.
import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { branchFor, runIdFor, type Job } from "@orchestrator/run-protocol";
import {
  buildTestImage,
  client,
  containerCount,
  fixture,
  orchestratorRoot,
  inContainer,
  pulls,
  remoteFile,
  removeContainers,
  runnerRoot,
  projectKeys,
  secrets,
  startRunner,
  type Runner,
} from "./harness.ts";

const execFileAsync = promisify(execFile);

let runner: Runner;
let api: ReturnType<typeof client>;
const prefix = `it${Date.now().toString(36)}`;
const containers: string[] = [];

beforeAll(async () => {
  buildTestImage();
  runner = await startRunner("runs");
  api = client(runner);
}, 300_000);

afterAll(async () => {
  await runner?.stop();
  if (!process.env.KEEP_CONTAINERS) removeContainers(containers);
});

let runs = 0;
// A job for a fixture repository whose .fake/ scripts drive the fake agents.
const job = (files: Record<string, string>, overrides: Partial<Job> = {}) => {
  runs += 1;
  const base = fixture({ "README.md": "# Fixture\n", ...files }, runner);
  const issue = `t-${runs}`;
  return {
    runId: runIdFor(prefix, issue, "0123456789abcdef"),
    runNumber: 1,
    project: prefix,
    issue,
    title: `Fixture change ${runs}`,
    description: "## Goal\nA fixture change.",
    acceptance: "- [ ] feature.txt exists.",
    ui: false,
    repo: base.repo,
    baseBranch: "staging",
    baseCommit: base.baseCommit,
    check: "bash check.sh",
    git: { name: "Ada Dev", email: "ada@example.test" },
    builder: "claude",
    reviewer: "codex",
    resolver: "claude",
    repairs: 1,
    pack: base.pack,
    ...overrides,
  };
};

const pass = `echo '{"verdict":"pass","findings":[]}' > "$VERDICT"; echo looks good`;
// What Claude Code's Stop hook does when a turn the person typed in the builder tab ends.
const personTurn = `echo '{"session_id":"person"}' | OR_ROLE=builder or-agent done`;
const statuses = async (runId: string) => (await api.view(runId)).events.map((e) => e.status);

describe("a run", () => {
  it("opens a PR into staging, takes later builder-tab changes through the checks, and finishes after the merge", async () => {
    const submission = job({
      ".fake/builder.sh": "echo hello > feature.txt; echo 'Added feature.txt'",
      ".fake/reviewer.sh": pass,
      "check.sh":
        'printf %s "$FIXTURE_KEY" > /workspace/runs/check-project-key; test -f feature.txt && echo check ok',
    });
    const { runId } = submission;
    expect(await api.submit(submission)).toMatchObject({ status: 201 });
    const { container } = await api.view(runId);
    containers.push(container);
    // ctrl run ask is refused before the run reaches its PR prompt.
    const early = await api.call("POST", `/runs/${runId}/ask`, { text: "Too soon." });
    expect(early).toMatchObject({
      status: 409,
      body: { error: expect.stringMatching(/; ask again when it reaches the PR prompt\.$/) },
    });

    const { event } = await api.waitFor(runId, ["pr_open"]);
    expect(event.message).toMatch(
      /^PR https:\/\/github\.test\/sample-owner\/fixture-\d+\/pull\/1 at \w{7}\. For more changes, ask the builder tab/,
    );
    expect(await statuses(runId)).toEqual([
      "preparing",
      "building",
      "building",
      "verifying",
      "in_code_review",
      "publishing",
      "pr_open",
    ]);

    // The Run object pushed the verified commit with the runner's token and opened a ready PR.
    const [pull] = pulls(runner, submission.repo);
    expect(pull).toMatchObject({
      head: branchFor(submission),
      base: "staging",
      draft: false,
      title: `[${submission.issue}] ${submission.title}`,
      token: secrets.GITHUB_TOKEN,
    });
    expect(pull.body).toContain("- [x] feature.txt exists.");
    expect(pull.body).toContain("1. Builder turn 1 (");
    expect(remoteFile(runner, submission.repo, branchFor(submission), "feature.txt")).toBe("hello");
    // The same commit on GitHub as in the sandbox, authored as the project's git identity.
    const candidate = inContainer(container, "git rev-parse HEAD");
    expect(runner.github.branchHead(submission.repo, branchFor(submission))).toBe(candidate);
    // The sandbox has no way to GitHub: no gh, no login, no credential helper, and no token.
    expect(inContainer(container, "command -v gh || echo none")).toBe("none");
    expect(
      inContainer(
        container,
        `env | grep -c test-github-token; grep -rls test-github-token /home/node /workspace/repo/.git | wc -l; git -C /workspace/repo config --get-all credential.helper | wc -l`,
      ).split(/\s+/),
    ).toEqual(["0", "0", "0"]);

    // Each agent got only its own credential, and the prompts carry the brief.
    expect(inContainer(container, "cat /workspace/runs/fake-builder-1.credentials")).toBe(
      `claude-token:${secrets.CLAUDE_CODE_OAUTH_TOKEN}`,
    );
    expect(inContainer(container, "cat /workspace/runs/fake-reviewer-1.credentials")).toMatch(
      /^codex-login:\{"login":"test-codex-v\d"\}$/,
    );
    expect(inContainer(container, "cat /workspace/runs/fake-builder-1.prompt")).toContain(
      `Issue ${submission.issue}: ${submission.title}`,
    );
    // The agents ran interactively in their tabs, each a new session with its prompt.
    expect(inContainer(container, "cat /workspace/runs/fake-builder-1.args")).toMatch(
      /^--permission-mode bypassPermissions You are implementing/,
    );
    expect(inContainer(container, "cat /workspace/runs/fake-reviewer-1.args")).toMatch(
      /^--dangerously-bypass-approvals-and-sandbox --dangerously-bypass-hook-trust You are reviewing/,
    );
    expect(inContainer(container, "cat /workspace/logs/checks.log")).toContain("check ok");
    // The builder's CLI got the runner's retry settings, to ride out a network drop.
    expect(inContainer(container, "cat /workspace/runs/fake-builder-1.retries")).toBe("15 600000");
    // The project's development keys are in every command: the agents' turns and the check.
    expect(inContainer(container, "cat /workspace/runs/fake-builder-1.project-key")).toBe(
      projectKeys.FIXTURE_KEY,
    );
    expect(inContainer(container, "cat /workspace/runs/check-project-key")).toBe(
      projectKeys.FIXTURE_KEY,
    );
    // The runner serves the sandbox's logs: the tab logs, and each task's own output.
    const logs = await api.logs(runId);
    expect(logs["checks.log"]).toContain("check ok");
    expect(logs["tasks/check-1.log"]).toBe("check ok\n");

    expect(await api.call("POST", `/runs/${runId}/finish`)).toMatchObject({
      status: 409,
      body: { error: expect.stringContaining("The PR has not merged") },
    });
    // A builder turn the person typed that changes nothing leaves the PR as it is…
    const quietAfter = (await api.view(runId)).events.length;
    inContainer(container, personTurn);
    await new Promise((resolve) => setTimeout(resolve, 8000));
    expect((await api.view(runId)).events).toHaveLength(quietAfter);
    // …and one that changes files goes through the check and review to the same PR.
    const editedAfter = (await api.view(runId)).events.at(-1)!.seq;
    inContainer(container, `echo more >> feature.txt && ${personTurn}`);
    const updated = await api.waitFor(runId, ["pr_open"], editedAfter);
    expect(updated.view.events.map((entry) => entry.status)).toContain("in_code_review");
    expect(updated.view.events.map((entry) => entry.status)).toContain("verifying");
    expect(remoteFile(runner, submission.repo, branchFor(submission), "feature.txt")).toBe(
      "hello\nmore",
    );
    expect(pulls(runner, submission.repo)).toHaveLength(1);

    // ctrl run ask hands the builder a request as if typed in its tab: the builder's scenario
    // writes feature.txt again, which changes it, so it goes through the check and review to the
    // same PR, and the review gets it as the person's request…
    const askedAfter = (await api.view(runId)).events.at(-1)!.seq;
    const asked = await api.call("POST", `/runs/${runId}/ask`, { text: "Put back hello." });
    expect(asked).toMatchObject({ status: 200, body: { asked: expect.stringMatching(/^ask-/) } });
    const answered = await api.waitFor(runId, ["pr_open"], askedAfter);
    expect(answered.view.events.map((entry) => entry.status)).toContain("in_code_review");
    expect(remoteFile(runner, submission.repo, branchFor(submission), "feature.txt")).toBe("hello");
    expect(inContainer(container, "cat /workspace/agents/builder/requests")).toContain(
      "Put back hello.",
    );
    expect(inContainer(container, "cat /workspace/runs/fake-reviewer-*.prompt")).toContain(
      "Put back hello.",
    );
    // …and one that changes nothing leaves the run at its PR prompt.
    const unchangedAfter = (await api.view(runId)).events.length;
    expect((await api.call("POST", `/runs/${runId}/ask`, { text: "Anything else?" })).status).toBe(
      200,
    );
    await new Promise((resolve) => setTimeout(resolve, 8000));
    expect((await api.view(runId)).events).toHaveLength(unchangedAfter);

    // The PR merges with a commit pushed on GitHub after the sandbox's (an applied suggestion).
    const suggestion = mkdtempSync(join(tmpdir(), "or-suggestion-"));
    const onGithub = (...args: string[]) =>
      execFileSync("git", args, { cwd: suggestion, encoding: "utf8" }).trim();
    onGithub(
      "clone",
      "-q",
      "-b",
      branchFor(submission),
      runner.github.repository(submission.repo),
      ".",
    );
    writeFileSync(join(suggestion, "feature.txt"), "hello\nsuggestion\n");
    onGithub(
      "-c",
      "user.name=gh",
      "-c",
      "user.email=gh@example.test",
      "commit",
      "-qam",
      "suggestion",
    );
    onGithub("push", "-q", "origin", `HEAD:${branchFor(submission)}`);
    rmSync(suggestion, { recursive: true, force: true });
    runner.github.merge(submission.repo, 1);
    // The run notices the merge by itself; the run tab then finishes it.
    const mergedAt = (await api.view(runId)).events.length;
    const noticed = await api.waitFor(runId, ["pr_merged"], mergedAt, 60_000);
    expect(noticed.event.message).toContain("has merged. Close");
    const finish = () => api.call("POST", `/runs/${runId}/finish`);
    // Edits in the sandbox that never reached the PR hold the finish back: uncommitted ones…
    inContainer(container, "echo unsaved > local.txt");
    expect(await finish()).toMatchObject({
      status: 409,
      body: { error: expect.stringContaining("uncommitted edits that are not in the merged PR") },
    });
    inContainer(container, "rm local.txt");
    // …and commits.
    inContainer(
      container,
      "echo local >> feature.txt && git -c user.name=me -c user.email=me@example.test commit -qam local",
    );
    expect(await finish()).toMatchObject({
      status: 409,
      body: { error: expect.stringContaining("commits that are not in the merged PR") },
    });
    inContainer(container, "git reset -q --hard HEAD~1");
    expect((await api.call("POST", `/runs/${runId}/finish`)).status).toBe(200);
    await api.waitFor(runId, ["closed"]);
    // workerd removes the container shortly after destroy(). It leaves the egress sidecar
    // (<container>-proxy), which ctrl close removes from the host.
    await expect.poll(() => containerCount(container), { timeout: 15_000, interval: 500 }).toBe(0);
  }, 180_000);

  it("waits at the preview, takes changes typed in the builder tab, and approves them", async () => {
    // The fake builder starts the dev server with or-dev and "opens" the app: it copies the page
    // into /workspace/screen, which the fake viewer shows.
    const look =
      "until curl -sf http://127.0.0.1:8000/ > /workspace/screen/index.html; do sleep 0.1; done";
    const submission = job(
      {
        ".fake/builder-1.sh": `cp /workspace/viewer-input /workspace/runs/input-in-turn-1; mkdir -p site && echo v1 > site/index.html && or-dev start && ${look}; echo 'Built v1'`,
        ".fake/builder-2.sh": `echo v2 > site/index.html && ${look}; echo 'Built v2'`,
        ".fake/reviewer.sh": pass,
        "check.sh": "grep -q v2 site/index.html",
      },
      {
        ui: true,
        dev: {
          command:
            'printf %s "$FIXTURE_KEY" > /workspace/runs/dev-project-key; python3 -u -m http.server 8000 --bind 127.0.0.1 --directory site',
        },
      },
    );
    const { runId } = submission;
    expect(await api.submit(submission)).toMatchObject({ status: 201 });
    const { container, viewer } = await api.view(runId);
    containers.push(container);
    expect(viewer).toMatch(new RegExp(`^/view/${runId}/[0-9a-f]{32}/$`));

    const first = await api.waitFor(runId, ["awaiting_ui_review"]);
    expect(first.event.message).toContain("open in the run's browser");
    expect(first.event.message).toContain("ask the builder tab for any changes");
    // The builder had the browser to itself for its turn; the person can click through it now.
    expect(inContainer(container, "cat /workspace/runs/input-in-turn-1")).toBe("off");
    expect(inContainer(container, "cat /workspace/viewer-input")).toBe("on");
    expect(await watch(runner.url, viewer!, "index.html")).toEqual({ status: 200, body: "v1\n" });
    expect(inContainer(container, "cat /workspace/runs/fake-builder-1.prompt")).toContain(
      "or-dev start",
    );

    // The person asks the builder for a change in its tab, in the same session.
    runner.typeTo(runId, "builder", "Make it v2.");
    await expect
      .poll(() => watch(runner.url, viewer!, "index.html"), { timeout: 15_000 })
      .toEqual({ status: 200, body: "v2\n" });
    expect(inContainer(container, "cat /workspace/runs/fake-builder-2.prompt")).toBe("Make it v2.");
    expect(inContainer(container, "cat /workspace/runs/fake-builder-2.args")).toBe("(pasted)");

    // Approving takes the change: the check needs v2, and the PR has it.
    await api.answer(runId, "approve");
    await api.waitFor(runId, ["pr_open"], first.view.events.length);
    expect(remoteFile(runner, submission.repo, branchFor(submission), "site/index.html")).toBe(
      "v2",
    );
    // The dev server the builder started is the one the run kept: or-dev did not start another.
    expect(inContainer(container, "grep -c '── or-dev' /workspace/logs/dev.log")).toBe("1");
    // or-dev knows the address the dev server serves the app on, from what it printed.
    expect(inContainer(container, "or-dev url")).toBe("http://127.0.0.1:8000");
    // The dev server has the project's development keys too.
    expect(inContainer(container, "cat /workspace/runs/dev-project-key")).toBe(
      projectKeys.FIXTURE_KEY,
    );
    // The reviewer was told to use the running app rather than start its own.
    expect(inContainer(container, "cat /workspace/runs/fake-reviewer-1.prompt")).toContain(
      "Do not start another dev server",
    );
  }, 180_000);

  it("serves a viewer, WebSocket included, on both sockets and the API only on loopback", async () => {
    const submission = job(
      {
        ".fake/builder.sh": "mkdir -p site && echo page > site/index.html; echo 'Built'",
        ".fake/reviewer.sh": pass,
        "check.sh": "true",
      },
      {
        ui: true,
        dev: { command: "python3 -u -m http.server 8000 --bind 127.0.0.1 --directory site" },
      },
    );
    const { runId } = submission;
    expect(await api.submit(submission)).toMatchObject({ status: 201 });
    containers.push((await api.view(runId)).container);
    const { view } = await api.waitFor(runId, ["awaiting_ui_review"]);
    const viewer = view.viewer!;

    // The bare link opens noVNC, view-only, with its WebSocket under the same path.
    const opened = await fetch(`${runner.publicUrl}${viewer}`, { redirect: "manual" });
    expect(opened.status).toBe(302);
    const location = new URL(opened.headers.get("location")!, runner.publicUrl);
    expect(location.pathname).toBe(`${viewer}vnc.html`);
    // x11vnc, not the client, decides whether clicks reach the browser.
    expect(location.searchParams.get("view_only")).toBe("0");
    expect(location.searchParams.get("path")).toBe(`${viewer.slice(1)}websockify`);
    expect(await watch(runner.publicUrl, viewer, "vnc.html")).toEqual({
      status: 200,
      body: "fake noVNC\n",
    });
    for (const base of [runner.url, runner.publicUrl]) {
      expect(await echo(`${base.replace("http", "ws")}${viewer}websockify`, "frame")).toBe("frame");
    }

    // A wrong token shows nothing; the public socket has no API.
    const wrong = viewer.replace(/[0-9a-f]{32}/, "0".repeat(32));
    expect((await watch(runner.publicUrl, wrong, "vnc.html")).status).toBe(404);
    for (const path of ["/health", `/runs/${runId}`]) {
      expect((await fetch(`${runner.publicUrl}${path}`)).status).toBe(404);
    }
    const forged = await fetch(`${runner.publicUrl}/runs/${runId}`, {
      headers: { "x-or-socket": "local" },
    });
    expect(forged.status).toBe(404);
    expect((await fetch(`${runner.url}/health`)).status).toBe(200);
    expect((await api.close(runId)).status).toBe(200);
  }, 180_000);

  it("runs two UI issues at once, each with its own checkout, dev server, viewer, and PR", async () => {
    // Both dev servers use port 8000 and listen on loopback only, like Vite or alchemy dev.
    const ui = (text: string) =>
      job(
        {
          ".fake/builder.sh": `mkdir -p site && echo ${text} > site/index.html && or-dev start && until curl -sf http://127.0.0.1:8000/ > /workspace/screen/index.html; do sleep 0.1; done; echo 'Built ${text}'`,
          ".fake/reviewer.sh": pass,
          "check.sh": "test -f site/index.html",
        },
        {
          ui: true,
          dev: { command: "python3 -u -m http.server 8000 --bind 127.0.0.1 --directory site" },
        },
      );
    const first = ui("first-feature");
    const second = ui("second-feature");
    expect(await api.submit(first)).toMatchObject({ status: 201 });
    expect(await api.submit(second)).toMatchObject({ status: 201 });
    const views = await Promise.all([first, second].map((s) => api.view(s.runId)));
    containers.push(...views.map((view) => view.container));
    expect(views[0].container).not.toBe(views[1].container);

    await Promise.all([first, second].map((s) => api.waitFor(s.runId, ["awaiting_ui_review"])));
    expect(await watch(runner.publicUrl, views[0].viewer!, "index.html")).toEqual({
      status: 200,
      body: "first-feature\n",
    });
    expect(await watch(runner.publicUrl, views[1].viewer!, "index.html")).toEqual({
      status: 200,
      body: "second-feature\n",
    });

    await Promise.all([first, second].map((s) => api.answer(s.runId, "approve")));
    await Promise.all([first, second].map((s) => api.waitFor(s.runId, ["pr_open"])));
    expect(remoteFile(runner, first.repo, branchFor(first), "site/index.html")).toBe(
      "first-feature",
    );
    expect(remoteFile(runner, second.repo, branchFor(second), "site/index.html")).toBe(
      "second-feature",
    );
  }, 180_000);

  it("repairs a failed check in the same Codex session and keeps Codex's refreshed login", async () => {
    const submission = job(
      {
        ".fake/builder-1.sh": [
          "echo broken > feature.txt",
          `echo '{"login":"test-codex-v2"}' > "$HOME/.codex/auth.json"`,
          "echo 'First try'",
        ].join("\n"),
        ".fake/builder-2.sh": "echo fixed > feature.txt; echo 'Fixed it'",
        ".fake/reviewer.sh": pass,
        "check.sh": 'grep -q fixed feature.txt || { echo "feature.txt is not fixed"; exit 1; }',
      },
      { builder: "codex", reviewer: "claude" },
    );
    const { runId } = submission;
    expect(await api.submit(submission)).toMatchObject({ status: 201 });
    const { container } = await api.view(runId);
    containers.push(container);

    const done = await api.waitFor(runId, ["pr_open"]);
    expect(done.view.events.map((e) => e.message)).toContainEqual(
      expect.stringMatching(/^Check failed on \w{7}, repair 1 of 1$/),
    );
    expect(inContainer(container, "cat /workspace/runs/fake-builder-2.prompt")).toContain(
      "feature.txt is not fixed",
    );
    expect(inContainer(container, "cat /workspace/runs/fake-builder-2.args")).toBe("(pasted)");
    // The second turn starts from the login Codex refreshed in the first.
    expect(inContainer(container, "cat /workspace/runs/fake-builder-2.credentials")).toBe(
      'codex-login:{"login":"test-codex-v2"}',
    );
    const login = (await api.call("GET", "/codex-login")).body;
    expect(login.changed).toBe(true);
    expect(Buffer.from(String(login.login), "base64").toString()).toBe(
      '{"login":"test-codex-v2"}\n',
    );
  }, 180_000);

  it("sends only the blocking findings to the builder, and rechecks them in the next review", async () => {
    const submission = job({
      ".fake/builder.sh": "date +%s%N >> feature.txt; echo 'Changed feature.txt'",
      ".fake/reviewer.sh": `echo '{"verdict":"changes","findings":[{"severity":"blocking","file":"feature.txt","summary":"Missing test.","scenario":"No test runs."},{"severity":"minor","file":"README.md","summary":"Mention the feature."}]}' > "$VERDICT"`,
      "check.sh": "test -f feature.txt",
    });
    const { runId } = submission;
    expect(await api.submit(submission)).toMatchObject({ status: 201 });
    const { container } = await api.view(runId);
    containers.push(container);

    const first = await api.waitFor(runId, ["awaiting_decision"]);
    expect(first.event.message).toMatch(/^Review still blocks \w{7}: Missing test\.$/);
    expect(first.view.prompt).toMatchObject({
      kind: "decision",
      answers: [
        { verb: "retry", text: "required" },
        { verb: "accept", effect: "opens the PR with these findings" },
        { verb: "abandon", effect: "ends the run without a PR" },
      ],
    });
    // Each review is a new reviewer session; the builder's repair is pasted into its own.
    expect(inContainer(container, "cat /workspace/runs/fake-reviewer-2.args")).toMatch(
      /^--dangerously-bypass-approvals-and-sandbox --dangerously-bypass-hook-trust You are reviewing/,
    );
    expect(inContainer(container, "cat /workspace/runs/fake-builder-2.args")).toBe("(pasted)");
    // The repair has only the blocking finding, and the second review checks the first one's.
    const repair = inContainer(container, "cat /workspace/runs/fake-builder-2.prompt");
    expect(repair).toContain("feature.txt: Missing test.");
    expect(repair).not.toContain("Mention the feature.");
    const recheck = inContainer(container, "cat /workspace/runs/fake-reviewer-2.prompt");
    expect(recheck).toContain("An earlier review of");
    expect(recheck).toContain("feature.txt: Missing test.");
    expect(recheck).not.toContain("Mention the feature.");
  }, 180_000);

  it("abandoning a round after the PR opened resets the sandbox to the published revision", async () => {
    const blocking = `echo '{"verdict":"changes","findings":[{"severity":"blocking","file":"feature.txt","summary":"Too much.","scenario":"It breaks."}]}' > "$VERDICT"`;
    const submission = job({
      ".fake/builder.sh": "echo repaired >> feature.txt; echo 'Repaired'",
      ".fake/builder-1.sh": "echo hello > feature.txt; echo 'Added feature.txt'",
      ".fake/reviewer.sh": blocking,
      ".fake/reviewer-1.sh": pass,
      "check.sh": "test -f feature.txt",
    });
    const { runId } = submission;
    expect(await api.submit(submission)).toMatchObject({ status: 201 });
    const { container } = await api.view(runId);
    containers.push(container);
    const opened = await api.waitFor(runId, ["pr_open"]);
    const published = inContainer(container, "git rev-parse HEAD");

    // A round of changes from the builder tab that the review keeps blocking, through its repair.
    inContainer(container, `echo edit >> feature.txt && touch new-file.txt && ${personTurn}`);
    const stuck = await api.waitFor(runId, ["awaiting_decision"], opened.event.seq);
    // Once the PR is open the gate also offers finish, after abandon.
    expect(stuck.view.prompt?.answers.at(-1)).toEqual({ verb: "finish" });
    expect(stuck.view.prompt?.answers.find((offer) => offer.verb === "abandon")).toEqual({
      verb: "abandon",
      effect: "discards this round and resets the sandbox to the last published PR revision",
    });
    expect(inContainer(container, "git rev-parse HEAD")).not.toBe(published);

    await api.answer(runId, "abandon");
    await api.waitFor(runId, ["pr_open"], stuck.event.seq);
    expect(inContainer(container, "git rev-parse HEAD")).toBe(published);
    expect(inContainer(container, "git status --porcelain")).toBe("");
    expect(inContainer(container, "cat feature.txt")).toBe("hello");
    expect(pulls(runner, submission.repo)).toHaveLength(1);
  }, 240_000);

  it("finishes from a decision gate: refused before the PR merged, and after it drops the round", async () => {
    const blocking = `echo '{"verdict":"changes","findings":[{"severity":"blocking","file":"feature.txt","summary":"Too much.","scenario":"It breaks."}]}' > "$VERDICT"`;
    const submission = job({
      ".fake/builder.sh": "echo repaired >> feature.txt; echo 'Repaired'",
      ".fake/builder-1.sh": "echo hello > feature.txt; echo 'Added feature.txt'",
      ".fake/reviewer.sh": blocking,
      ".fake/reviewer-1.sh": pass,
      "check.sh": "test -f feature.txt",
    });
    const { runId } = submission;
    expect(await api.submit(submission)).toMatchObject({ status: 201 });
    const { container } = await api.view(runId);
    containers.push(container);
    const opened = await api.waitFor(runId, ["pr_open"]);
    const published = inContainer(container, "git rev-parse HEAD");
    inContainer(container, `echo edit >> feature.txt && touch new-file.txt && ${personTurn}`);
    const stuck = await api.waitFor(runId, ["awaiting_decision"], opened.event.seq);
    expect(stuck.view.prompt?.answers.at(-1)).toEqual({ verb: "finish" });

    // Not merged: refused, and the gate stays open with the round untouched.
    expect(await api.call("POST", `/runs/${runId}/finish`)).toMatchObject({
      status: 409,
      body: { error: expect.stringContaining("The PR has not merged") },
    });
    const still = await api.view(runId);
    expect(still.status).toBe("awaiting_decision");
    expect(still.prompt?.gate).toBe(stuck.view.prompt?.gate);
    expect(inContainer(container, "git rev-parse HEAD")).not.toBe(published);

    // Merged: the unpublished round is dropped and the run is removed.
    runner.github.merge(submission.repo, 1);
    expect(await api.call("POST", `/runs/${runId}/finish`)).toMatchObject({
      status: 200,
      body: { destroyed: true },
    });
    await api.waitFor(runId, ["closed"]);
    await expect.poll(() => containerCount(container), { timeout: 15_000, interval: 500 }).toBe(0);
  }, 240_000);

  it("pauses a review that wrote no verdict, and the retried review's verdict goes on", async () => {
    const submission = job({
      ".fake/builder.sh": "echo hello > feature.txt; echo 'Added feature.txt'",
      ".fake/reviewer-1.sh": "echo 'Forgot the verdict.'",
      ".fake/reviewer-2.sh": pass,
      "check.sh": "true",
    });
    const { runId } = submission;
    expect(await api.submit(submission)).toMatchObject({ status: 201 });
    containers.push((await api.view(runId)).container);
    const { event } = await api.waitFor(runId, ["awaiting_recovery"]);
    expect(event.message).toBe(
      "review-1 paused: The reviewer finished without writing its verdict file. See the reviewer tab. — retrying in 10 s (attempt 1 of up to 30 minutes).",
    );
    await api.answer(runId, "retry");
    await api.waitFor(runId, ["pr_open"]);
  }, 180_000);

  it("ctrl close archives the run's logs in the issue's run folder, with secrets redacted", async () => {
    const submission = job(
      {
        ".fake/builder.sh": "echo hello > feature.txt; echo 'Added feature.txt'",
        ".fake/reviewer.sh": pass,
        "check.sh": "echo check ok",
      },
      { builder: "claude", reviewer: "claude" },
    );
    const { runId } = submission;
    expect(await api.submit(submission)).toMatchObject({ status: 201 });
    const { container } = await api.view(runId);
    containers.push(container);
    await api.waitFor(runId, ["pr_open"]);
    // The runner's token reaches a log, as a failing command might print it.
    inContainer(container, `echo "token ${secrets.GITHUB_TOKEN}" >> /workspace/logs/checks.log`);

    // A project with a Beads store and an issue whose run this is, as dispatch leaves them.
    const home = mkdtempSync(join(tmpdir(), "or-close-"));
    const store = join(home, prefix);
    mkdirSync(store);
    const sh = (command: string, args: string[], input?: string) =>
      execFileSync(command, args, { cwd: store, input, encoding: "utf8", env: ctrlEnv }).trim();
    const ctrlEnv = {
      ...process.env,
      XDG_STATE_HOME: join(home, "state"),
      // The project is the folder with a store in this root.
      OR_PROJECT_ROOTS: home,
      OR_RUNNER_DIR: runner.runnerDir,
      FAKE_HERDR_DIR: runner.herdrDir,
      PATH: `${join(runnerRoot, "tests/integration/bin")}:${process.env.PATH}`,
      // What ctrl on this host knows as the runner's secret.
      GITHUB_TOKEN: secrets.GITHUB_TOKEN,
    };
    // An earlier test's Codex refreshed its login, so close saves it in the runner folder's
    // secrets: give that folder an age key and a creation rule, as a prepared host has.
    const ageKey = join(home, "age.txt");
    execFileSync("age-keygen", ["-o", ageKey], { stdio: "ignore" });
    const publicKey = /public key: (age1\w+)/.exec(readFileSync(ageKey, "utf8"))![1];
    writeFileSync(join(runner.runnerDir, ".sops.yaml"), `creation_rules:\n  - age: ${publicKey}\n`);
    Object.assign(ctrlEnv, { SOPS_AGE_KEY_FILE: ageKey });
    try {
      sh("git", ["init", "-q", "-b", "main"]);
      sh("git", ["config", "user.name", "Test"]);
      sh("git", ["config", "user.email", "test@example.test"]);
      writeFileSync(join(store, "README.md"), "# Store\n");
      sh("git", ["add", "README.md"]);
      sh("git", ["commit", "-q", "-m", "init"]);
      sh("bd", ["init", "--prefix=it", "--skip-hooks", "--skip-agents", "--quiet"]);
      const { id } = JSON.parse(
        sh(
          process.execPath,
          [join(orchestratorRoot, "src/cli.ts"), "draft", "-"],
          JSON.stringify({
            project: prefix,
            title: "Logs after close",
            goal: "Keep logs.",
            scope: "Archive them.",
            acceptanceCriteria: ["They are archived."],
          }),
        ),
      ) as { id: string };
      sh("bd", ["update", id, `--set-metadata=run_id=${runId}`, "--set-metadata=run_host=local"]);

      // --force closes without verifying a merge; the logs are archived first either way.
      // Asynchronous: the run's API socket is forwarded by this process, which must stay free to
      // answer ctrl's requests.
      await execFileAsync(
        process.execPath,
        [join(orchestratorRoot, "src/cli.ts"), "close", prefix, id, "--force"],
        {
          cwd: store,
          env: ctrlEnv,
        },
      );

      const dir = join(home, "state/orchestrator/telemetry", prefix, id, "run-1");
      const archived: Record<string, string> = {};
      for (const name of readdirSync(dir, { recursive: true, encoding: "utf8" })) {
        if (statSync(join(dir, name)).isFile())
          archived[name] = readFileSync(join(dir, name), "utf8");
      }
      expect(archived["checks.log"]).toContain("check ok");
      expect(archived["checks.log"]).toContain("token [redacted:GITHUB_TOKEN]");
      expect(archived["tasks/check-1.log"]).toContain("check ok");
      expect(Object.values(archived).join("\n")).not.toContain(secrets.GITHUB_TOKEN);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
    await expect.poll(() => containerCount(container), { timeout: 15_000, interval: 500 }).toBe(0);
  }, 240_000);

  it("serves the run's spans: operations, tasks, and a recovery pause with its answer", async () => {
    const submission = job({
      ".fake/builder-1.sh": "echo 'API Error: Connection error'; exit 1",
      ".fake/builder.sh": "echo hello > feature.txt; echo 'Added feature.txt'",
      ".fake/reviewer.sh": pass,
      "check.sh": "true",
    });
    const { runId } = submission;
    expect(await api.submit(submission)).toMatchObject({ status: 201 });
    containers.push((await api.view(runId)).container);
    const paused = await api.waitFor(runId, ["awaiting_recovery"]);

    // Live: the run span and the recovery pause are open, and the failed build is an error.
    const live = await api.spans(runId);
    const attributes = {
      "or.project": prefix,
      "or.issue.id": submission.issue,
      "or.run.id": runId,
    };
    for (const span of live) expect(span.attributes).toMatchObject(attributes);
    expect(live.map((span) => span.name).slice(0, 2)).toEqual(["run #1", "prepare"]);
    const run = live[0];
    expect(run.parentSpanId).toBeUndefined();
    expect(live.find((span) => span.name === "prepare")).toMatchObject({
      parentSpanId: run.spanId,
      attributes: { "or.operation": "prepare" },
    });
    const build = live.find((span) => span.name === "build 1")!;
    expect(build.attributes["or.operation"]).toBe("build");
    expect(build.error).toContain("Builder turn 1 failed (exit 1)");
    const turn = live.find((span) => span.name === "builder turn 1")!;
    expect(turn.parentSpanId).toBe(build.spanId);
    expect(live.find((span) => span.name === "recovery")).toMatchObject({
      parentSpanId: run.spanId,
      error: expect.stringContaining("build-1 paused"),
    });

    await api.answer(runId, "retry", { text: "The API is back." });
    await api.waitFor(runId, ["pr_open"], paused.event.seq);
    const spans = await api.spans(runId);
    const recovery = spans.find((span) => span.name === "recovery")!;
    expect(recovery.attributes).toMatchObject({
      "or.answer": "retry",
      "or.guidance": "The API is back.",
    });
    // The agent's own output is in its tab and session log; the turn's tail says how it ended.
    expect(recovery.events?.[0].attributes?.["or.output.tail"]).toContain(
      "claude exited (code 1) before it finished the turn",
    );
    expect(spans.filter((span) => span.name === "build 1").map((span) => !!span.error)).toEqual([
      true,
      false,
    ]);
    for (const name of ["commit 1", "check 1", "review 1", "publish 1", "watch 1"]) {
      expect(spans.find((span) => span.name === name)?.parentSpanId).toBe(run.spanId);
    }
    // In order: each span starts no earlier than the one before.
    expect(spans.map((span) => span.startMs)).toEqual(
      [...spans.map((span) => span.startMs)].sort((a, b) => a - b),
    );
    expect(new Set(spans.map((span) => span.spanId)).size).toBe(spans.length);
  }, 240_000);

  it("pauses when the builder's CLI exits in the middle of its turn", async () => {
    const submission = job({ ".fake/builder.sh": "echo 'API Error: Connection error'; exit 1" });
    const { runId } = submission;
    expect(await api.submit(submission)).toMatchObject({ status: 201 });
    containers.push((await api.view(runId)).container);
    const { event } = await api.waitFor(runId, ["awaiting_recovery"]);
    expect(event.message).toContain(
      "Builder turn 1 failed (exit 1): claude exited (code 1) before it finished the turn.",
    );
  }, 120_000);
});

describe("the runner API", () => {
  it("rejects an invalid job, a repeated run, an unknown run, and answers its prompt does not take", async () => {
    const submission = job({ ".fake/builder.sh": "echo 'Nothing to do'" });
    expect(await api.submit({ ...submission, repo: "not a repo" })).toEqual({
      status: 400,
      body: { error: "job.repo must be a GitHub owner/name" },
    });
    expect(await api.submit(submission)).toMatchObject({ status: 201 });
    containers.push((await api.view(submission.runId)).container);
    expect(await api.submit(submission)).toMatchObject({
      status: 409,
      body: { runId: submission.runId },
    });
    expect(await api.call("GET", "/runs/no-such-run")).toEqual({
      status: 404,
      body: { error: "No run no-such-run." },
    });
    const { runId } = submission;
    // The builder changed nothing: the run asks, without accept, since there is nothing to go on with.
    const { event, view } = await api.waitFor(runId, ["awaiting_decision"]);
    expect(event.message).toBe("The builder made no changes: Nothing to do.");
    expect(view.prompt).toEqual({
      gate: event.seq,
      kind: "decision",
      answers: [
        { verb: "retry", text: "required" },
        { verb: "abandon", effect: "ends the run without a PR" },
      ],
    });
    expect(await api.call("POST", `/runs/${runId}/answers`, "abandon")).toEqual({
      status: 400,
      body: { error: "An answer is a JSON object with gate and verb." },
    });
    expect(await api.answer(runId, "abandon", { gate: event.seq - 1 })).toEqual({
      status: 409,
      body: { error: "The run already moved on from this prompt." },
    });
    expect(await api.answer(runId, "accept")).toEqual({
      status: 400,
      body: { error: "accept is not an answer here. Answer retry or abandon." },
    });
    expect(await api.answer(runId, "retry")).toEqual({
      status: 400,
      body: { error: "retry needs guidance for the builder." },
    });
    expect(await api.call("POST", `/runs/${runId}/events`, { type: "close" })).toMatchObject({
      status: 404,
    });
    expect(await api.answer(runId, "abandon", { gate: event.seq })).toEqual({
      status: 200,
      body: { sent: "decision" },
    });
    // A second answer to the same prompt, sent before the run moved on or after, is refused.
    expect(await api.answer(runId, "abandon", { gate: event.seq })).toMatchObject({ status: 409 });
    await api.waitFor(runId, ["abandoned"], event.seq);
    expect((await api.close(runId)).status).toBe(200);
    await api.waitFor(runId, ["closed"]);
  }, 120_000);
});

// A file from a run's viewer, as the person's browser loads it.
const watch = async (base: string, viewer: string, file: string) => {
  const response = await fetch(`${base}${viewer}${file}`);
  return { status: response.status, body: await response.text() };
};

// Sends one binary frame through a viewer's WebSocket, the way noVNC talks to x11vnc, and returns
// what comes back: the fake viewer's VNC stand-in echoes it.
const echo = (url: string, text: string) =>
  new Promise<string>((resolve, reject) => {
    const socket = new WebSocket(url, ["binary"]);
    socket.binaryType = "arraybuffer";
    const timer = setTimeout(() => reject(new Error(`No echo from ${url}`)), 10_000);
    socket.onopen = () => socket.send(new TextEncoder().encode(text));
    socket.onmessage = (message) => {
      clearTimeout(timer);
      resolve(new TextDecoder().decode(message.data as ArrayBuffer));
      socket.close();
    };
    socket.onerror = () => reject(new Error(`WebSocket to ${url} failed`));
  });
