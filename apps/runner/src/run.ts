import { tabsProblem, type BrowserTab } from "./browser.ts";
import type {
  Asked,
  BroughtIn,
  Checkout,
  Commit,
  Finished,
  Head,
  Contained,
  Markers,
  Moved,
  PersonRequest,
  PersonTurns,
  Published,
  Requests,
  Restored,
  ReviewCheckout,
  Settled,
  Started,
  Status,
  TaskState,
  TaskUsage,
  TurnUsage,
  Verified,
} from "@orchestrator/sandbox/results";
import { DurableObject } from "cloudflare:workers";
import {
  canFinish,
  checkAnswer,
  isEnded,
  knownSecrets,
  lastLines,
  redactSpan,
  runSpanId,
  serializeSpans,
  traceIdFor,
  type Span,
  noRecovery,
  openPrompt,
  branchFor,
  commitMessage,
  pullRequestTitle,
  projectEnv,
  type Agent,
  type Answer,
  type Job,
  type PromptSpec,
  type RunEvent,
  type RunStatus,
  type RunView,
} from "@orchestrator/run-protocol";
import type { Env } from "./env.ts";
import { fetchBranch, pushCommit } from "./git-remote.ts";
import { GitHub } from "./github.ts";
import { type Finding, pullRequestBody } from "./prompts.ts";
import { finish, mergeable, mergedHead, prNumber, publish } from "./publish.ts";
import { sandboxEnv, taskEnv } from "./task-env.ts";

// A fresh ID each time workerd starts. A container started under another boot has lost its
// internet: workerd reattaches it but only a fresh start configures its egress.
let boot: string | undefined;
const bootId = () => (boot ??= crypto.randomUUID());

// The newest Codex login. Codex refreshes it during turns and the refresh token rotates, so
// every turn starts from the latest copy and `ctrl close` saves it back with sops.
let codexLogin: string | undefined;
// Maps host.docker.internal to the container's default gateway when nothing names it.
const hostAlias = [
  "getent hosts host.docker.internal >/dev/null && exit 0",
  "gw=$(awk '$2 == \"00000000\" { print $3; exit }' /proc/net/route)",
  '[ -n "$gw" ] || exit 0',
  "printf '%d.%d.%d.%d host.docker.internal\\n' 0x${gw:6:2} 0x${gw:4:2} 0x${gw:2:2} 0x${gw:0:2} >> /etc/hosts",
].join("\n");

export const latestCodexLogin = (env: Env) => codexLogin ?? env.CODEX_AUTH_JSON;

export type TaskResult = TaskUsage &
  TurnUsage & {
    exit: number;
    // The end of the task's output, or of the agent's final message.
    tail: string;
    session?: string;
    // A review's verdict file, or null when the reviewer wrote none.
    verdict?: string | null;
    // Set when the task could not finish, for example because the container stopped.
    error?: string;
  };

type TaskSpec = {
  name: string;
  // The Herdr tab: an agent turn's role (builder, reviewer, or resolver), or the log a command writes to
  // (checks or dev).
  log: string;
  title: string;
  // The checkout unless given, such as a review's own checkout.
  cwd?: string;
  // A command, or an agent turn: its prompt, whether it starts a new session, and whether it is
  // a review, which writes a verdict file.
  command?: string;
  agent?: Agent;
  prompt?: string;
  fresh?: boolean;
  verdict?: boolean;
};

const home = "/home/node";
const imagePath =
  "/usr/local/share/pnpm/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";
const packChunk = 1_000_000;
// How often the PR watch's state is read from GitHub.
const prPollMs = 30_000;

// workerd names a Durable Object's container workerd-<uniqueKey>-<object id> (uniqueKey from
// workerd/config.capnp) and starts a <name>-proxy egress sidecar next to it. Labels passed to
// start() do not reach Docker, so the Herdr tabs find a run's container by this name.
const containerPrefix = "workerd-runner-Run-";

// The one port a UI run exposes: or-viewer's noVNC and its WebSocket, view-only. The project's
// own ports stay inside the sandbox, where the run's browser opens them.
const viewerPort = 6080;

// Text for a command's stdin.
const text = (value: string) => new Blob([new TextEncoder().encode(value)]).stream();

export class Run extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    const sql = ctx.storage.sql;
    sql.exec("CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT)");
    sql.exec(
      "CREATE TABLE IF NOT EXISTS events (seq INTEGER PRIMARY KEY, at TEXT, status TEXT, message TEXT, prompt TEXT)",
    );
    sql.exec("CREATE TABLE IF NOT EXISTS base_pack (seq INTEGER PRIMARY KEY, data TEXT)");
    sql.exec("CREATE TABLE IF NOT EXISTS guidance (seq INTEGER PRIMARY KEY, at TEXT, text TEXT)");
    sql.exec(
      "CREATE TABLE IF NOT EXISTS tasks (name TEXT PRIMARY KEY, agent TEXT, done INTEGER DEFAULT 0)",
    );
    // The run's spans, by span ID. A span still open has no end. Rows keep their insertion
    // order, which is the order the spans started in.
    sql.exec(
      "CREATE TABLE IF NOT EXISTS spans (id TEXT PRIMARY KEY, parent TEXT, name TEXT, start_ms INTEGER, end_ms INTEGER, attributes TEXT, error TEXT, tail TEXT)",
    );
  }

  private get(k: string) {
    return (this.ctx.storage.sql.exec("SELECT v FROM meta WHERE k = ?", k).toArray()[0]?.v ??
      null) as string | null;
  }
  private set(k: string, v: string) {
    this.ctx.storage.sql.exec("INSERT OR REPLACE INTO meta (k, v) VALUES (?, ?)", k, v);
  }
  private job(): Job {
    const job = this.get("job");
    if (!job) throw new Error("This run has no job.");
    return JSON.parse(job) as Job;
  }

  // Stores the job and its base pack, base64. Returns false when the run already exists.
  init(job: Job, pack: string) {
    if (this.get("job")) return false;
    this.set("job", JSON.stringify(job));
    for (let i = 0; i * packChunk < pack.length; i += 1) {
      this.ctx.storage.sql.exec(
        "INSERT INTO base_pack (seq, data) VALUES (?, ?)",
        i,
        pack.slice(i * packChunk, (i + 1) * packChunk),
      );
    }
    this.report("preparing", `Dispatched ${job.issue} “${job.title}”`);
    return true;
  }

  // A pause reports the prompt it waits on with its event; any later event closes the prompt.
  report(status: RunStatus, message: string, prompt?: PromptSpec) {
    this.ctx.storage.sql.exec(
      "INSERT INTO events (at, status, message, prompt) VALUES (?, ?, ?, ?)",
      new Date().toISOString(),
      status,
      message,
      prompt ? JSON.stringify(prompt) : null,
    );
    this.set("status", status);
    if (isEnded(status)) this.endRun(status, message);
  }

  // ---- Spans ----

  // Starts a span, or starts it again: the same ID replaces the earlier write. Called only
  // inside Workflow steps, so a replay does not reach it.
  spanStart(
    id: string,
    span: {
      name: string;
      parent?: string;
      attributes?: Record<string, string | number>;
      // A span that opens because of an error, such as a recovery pause, shows it while open.
      error?: string;
      tail?: string;
    },
  ) {
    this.ctx.storage.sql.exec(
      `INSERT INTO spans (id, parent, name, start_ms, end_ms, attributes, error, tail)
       VALUES (?, ?, ?, ?, NULL, ?, ?, ?)
       ON CONFLICT (id) DO UPDATE SET parent = excluded.parent, name = excluded.name,
         start_ms = excluded.start_ms, end_ms = NULL, attributes = excluded.attributes,
         error = excluded.error, tail = excluded.tail`,
      id,
      span.parent ?? null,
      span.name,
      Date.now(),
      JSON.stringify(span.attributes ?? {}),
      span.error ?? null,
      span.error === undefined ? null : lastLines(span.tail ?? span.error),
    );
  }

  // Ends a span, as an error when it has a message. Ending an ended span leaves it as it was.
  spanEnd(
    id: string,
    end: { error?: string; tail?: string; attributes?: Record<string, string | number> } = {},
  ) {
    const row = this.ctx.storage.sql
      .exec("SELECT attributes FROM spans WHERE id = ? AND end_ms IS NULL", id)
      .toArray()[0] as { attributes: string } | undefined;
    if (!row) return;
    this.ctx.storage.sql.exec(
      "UPDATE spans SET end_ms = ?, attributes = ?, error = ?, tail = ? WHERE id = ?",
      Date.now(),
      JSON.stringify({ ...JSON.parse(row.attributes), ...end.attributes }),
      end.error ?? null,
      end.error === undefined ? null : lastLines(end.tail ?? end.error),
      id,
    );
  }

  // The run ended as closed, failed, or abandoned: the run span ends with it, and so does any
  // span a stopped Workflow left open.
  private endRun(status: RunStatus, message: string) {
    const job = this.get("job");
    if (!job) return;
    const runSpan = runSpanId((JSON.parse(job) as Job).runId);
    this.spanEnd(runSpan, status === "failed" ? { error: message } : {});
    this.ctx.storage.sql.exec("UPDATE spans SET end_ms = ? WHERE end_ms IS NULL", Date.now());
  }

  // The run's spans, in the order they started, as one OTLP TracesData JSON. A span still open
  // ends now. Null when the run does not exist.
  spans() {
    const job = this.get("job");
    if (!job) return null;
    const { runId, project, issue } = JSON.parse(job) as Job;
    const now = Date.now();
    const rows = this.ctx.storage.sql
      .exec(
        "SELECT id, parent, name, start_ms, end_ms, attributes, error, tail FROM spans ORDER BY start_ms, rowid",
      )
      .toArray() as {
      id: string;
      parent: string | null;
      name: string;
      start_ms: number;
      end_ms: number | null;
      attributes: string;
      error: string | null;
      tail: string | null;
    }[];
    const secrets = knownSecrets({
      GITHUB_TOKEN: this.env.GITHUB_TOKEN,
      CLAUDE_CODE_OAUTH_TOKEN: this.env.CLAUDE_CODE_OAUTH_TOKEN,
      CODEX_AUTH_JSON: latestCodexLogin(this.env),
      PROJECT_ENV: this.env.PROJECT_ENV,
    });
    const traceId = traceIdFor(project, issue);
    return serializeSpans(
      rows.map((row): Span => {
        const endMs = row.end_ms ?? now;
        return redactSpan(
          {
            traceId,
            spanId: row.id,
            ...(row.parent ? { parentSpanId: row.parent } : {}),
            name: row.name,
            startMs: row.start_ms,
            endMs,
            attributes: {
              "or.project": project,
              "or.issue.id": issue,
              "or.run.id": runId,
              ...JSON.parse(row.attributes),
            },
            ...(row.error === null
              ? {}
              : {
                  error: row.error,
                  events: [
                    {
                      name: "exception",
                      timeMs: endMs,
                      attributes: {
                        "exception.message": row.error,
                        "or.output.tail": row.tail ?? "",
                      },
                    },
                  ],
                }),
          },
          secrets,
        );
      }),
    );
  }

  private sequence() {
    return Number(this.ctx.storage.sql.exec("SELECT max(seq) AS seq FROM events").one().seq);
  }

  // Checks a person's answer against the open prompt and reserves its gate, so a second answer
  // to the same prompt is refused while the first is on its way to the workflow.
  answer(value: unknown) {
    if (this.get("finish_verified") || this.get("finishing")) {
      return { refusal: "The run is finishing.", status: 409 as const };
    }
    const checked = checkAnswer(this.prompt(), value, Number(this.get("answered_gate") || -1));
    if ("event" in checked || "resolve" in checked) {
      this.set("answered_gate", String((value as Answer).gate));
    }
    return checked;
  }

  // The prompt the latest event opened, with finish where the run can finish.
  private prompt() {
    const latest = this.ctx.storage.sql
      .exec("SELECT seq, prompt FROM events ORDER BY seq DESC LIMIT 1")
      .toArray()[0] as { seq: number; prompt: string | null } | undefined;
    const prompt = latest?.prompt
      ? { gate: latest.seq, ...(JSON.parse(latest.prompt) as PromptSpec) }
      : null;
    return openPrompt(prompt, this.finishable());
  }

  // Every prompt offers finish once the run has a PR.
  private finishable() {
    return canFinish(this.get("status") as RunStatus, this.get("pr_url") !== null);
  }

  releaseAnswer(seq: number) {
    if (this.get("answered_gate") === String(seq)) this.set("answered_gate", "");
  }

  view(after = 0) {
    const job = this.get("job");
    if (!job) return null;
    const { runId, project, issue, title, builder, reviewer, resolver, ui, preview } = JSON.parse(
      job,
    ) as Job;
    const rows = this.ctx.storage.sql
      .exec("SELECT seq, at, status, message, prompt FROM events WHERE seq > ? ORDER BY seq", after)
      .toArray() as {
      seq: number;
      at: string;
      status: RunStatus;
      message: string;
      prompt: string | null;
    }[];
    const events = rows.map(({ prompt, ...event }): RunEvent =>
      prompt ? { ...event, prompt: JSON.parse(prompt) as PromptSpec } : event,
    );
    return {
      runId,
      project,
      issue,
      title,
      builder,
      reviewer,
      // A run dispatched before resolvers existed resolves with claude.
      resolver: resolver ?? "claude",
      status: this.get("status") as RunStatus,
      events,
      prompt: this.prompt(),
      canFinish: this.finishable(),
      container: `${containerPrefix}${this.ctx.id.toString()}`,
      // Where the person watches the run's browser, on either of the runner's sockets.
      // A device-preview run has no browser, so no viewer.
      viewer: ui && !preview ? `/view/${runId}/${this.viewerToken()}/` : null,
      ...(ui && preview ? { preview } : {}),
    } satisfies RunView;
  }

  // A UI run's viewer link carries a random token, so a run ID alone does not show its browser.
  private viewerToken() {
    let token = this.get("viewer_token");
    if (!token) {
      token = crypto.randomUUID().replaceAll("-", "");
      this.set("viewer_token", token);
    }
    return token;
  }

  // ---- Container ----

  private container() {
    const container = this.ctx.container;
    if (!container) throw new Error("The Run object has no container configured.");
    return container;
  }

  // Fails with a clear message when the sandbox cannot be used.
  private fresh() {
    const container = this.container();
    if (!container.running) throw new Error("The sandbox container is not running.");
    if (this.get("boot") !== bootId()) {
      throw new Error(
        `${noRecovery} workerd restarted since this sandbox started, so its container has no internet. Stop it with ctrl close --keep-open and dispatch the issue again.`,
      );
    }
    return container;
  }

  private async exec(
    script: string,
    options: { env?: Record<string, string>; stdin?: ReadableStream; user?: string } = {},
  ) {
    const process = await this.fresh().exec(["bash", "-c", script], {
      user: options.user ?? "node",
      env: { HOME: home, PATH: imagePath, ...options.env },
      stdin: options.stdin,
    });
    const output = await process.output();
    const decode = (buffer: ArrayBuffer) => new TextDecoder().decode(buffer).trim();
    return { exit: output.exitCode, stdout: decode(output.stdout), stderr: decode(output.stderr) };
  }

  // Runs an or-sandbox verb, the runner's tool inside the sandbox, and returns its JSON result.
  // It fails with `what` and the tool's message.
  private async sandbox<T>(
    args: string[],
    what: string,
    options: { stdin?: ReadableStream; env?: Record<string, string> } = {},
  ): Promise<T> {
    const process = await this.fresh().exec(["or-sandbox", ...args], {
      user: "node",
      env: { HOME: home, PATH: imagePath, ...options.env },
      stdin: options.stdin,
    });
    const output = await process.output();
    const decode = (buffer: ArrayBuffer) => new TextDecoder().decode(buffer).trim();
    if (output.exitCode !== 0) {
      throw new Error(`${what}: ${decode(output.stderr) || `or-sandbox exit ${output.exitCode}`}`);
    }
    return JSON.parse(decode(output.stdout)) as T;
  }

  // Runs an or-sandbox verb whose output is bytes, such as a git pack.
  private async sandboxBytes(
    args: string[],
    what: string,
    options: { stdin?: ReadableStream } = {},
  ): Promise<Uint8Array> {
    const process = await this.fresh().exec(["or-sandbox", ...args], {
      user: "node",
      env: { HOME: home, PATH: imagePath },
      stdin: options.stdin,
    });
    const output = await process.output();
    if (output.exitCode !== 0) {
      const message = new TextDecoder().decode(output.stderr).trim();
      throw new Error(`${what}: ${message || `or-sandbox exit ${output.exitCode}`}`);
    }
    return new Uint8Array(output.stdout);
  }

  // GitHub, with the runner's token, which never enters the sandbox: its REST API for the run's
  // PR, and its git remote for the run's repository.
  private github() {
    if (!this.env.GITHUB_TOKEN) {
      throw new Error("GITHUB_TOKEN is not set. Store it with ctrl secrets set GITHUB_TOKEN.");
    }
    const job = this.job();
    return {
      api: new GitHub(this.env.GITHUB_API, job.repo, this.env.GITHUB_TOKEN),
      remote: { url: `${this.env.GITHUB_GIT}/${job.repo}.git`, token: this.env.GITHUB_TOKEN },
    };
  }

  // The run's base snapshot, the pack dispatch submitted.
  private snapshot() {
    const chunks = this.ctx.storage.sql
      .exec("SELECT data FROM base_pack ORDER BY seq")
      .toArray()
      .map((row) => row.data as string);
    const pack = Uint8Array.from(atob(chunks.join("")), (c) => c.charCodeAt(0));
    return { base: this.job().baseCommit, pack };
  }

  // The sandbox's logs, as they are: the tar `or-sandbox logs` prints, base64 so that it crosses
  // JSON. No secret goes into the sandbox for this; ctrl redacts them on the run's host. Reading
  // local files needs no internet, so a sandbox that workerd restarted away from still answers:
  // only a stopped container does not.
  async logs(): Promise<string> {
    const container = this.container();
    if (!container.running) throw new Error("The sandbox container is not running.");
    const process = await container.exec(["or-sandbox", "logs"], {
      user: "node",
      env: { HOME: home, PATH: imagePath },
    });
    const output = await process.output();
    if (output.exitCode !== 0) {
      const message = new TextDecoder().decode(output.stderr).trim();
      throw new Error(`Reading the logs: ${message || `or-sandbox exit ${output.exitCode}`}`);
    }
    // btoa takes a binary string, built in pieces that fit the call stack.
    const bytes = new Uint8Array(output.stdout);
    let binary = "";
    for (let i = 0; i < bytes.length; i += 0x8000) {
      binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    }
    return btoa(binary);
  }

  private async must(script: string, what: string, env?: Record<string, string>) {
    const result = await this.exec(script, { env });
    if (result.exit !== 0) {
      throw new Error(`${what} failed (exit ${result.exit}): ${result.stderr || result.stdout}`);
    }
    return result.stdout;
  }

  // Starts the container, checks its internet, and checks out the base commit on the run's
  // branch from the submitted base pack. The container's environment holds the project's
  // development keys, so every command in it has them: the agents' turns, the dev server, and
  // the check.
  async prepare() {
    const job = this.job();
    const container = this.container();
    if (!container.running) {
      container.start({
        image: container.images.sandbox,
        enableInternet: true,
        env: {
          ...projectEnv(this.env.DEV_ENV),
          ...projectEnv(this.env.PROJECT_ENV),
          ...sandboxEnv(this.env.OR_CPUS, job.preview ? this.env.PREVIEW_URL : undefined),
        },
      });
      this.set("boot", bootId());
    }
    await container.setInactivityTimeout(7 * 24 * 60 * 60 * 1000);
    await this.waitForExec();
    // The sandbox reaches the machine's services at host.docker.internal. Docker Desktop names it;
    // Docker on Linux does not, so the name goes to the container's gateway, the machine.
    await this.exec(hostAlias, { user: "root" });
    const reach = await this.exec(
      "curl -sS -m 15 -o /dev/null -w '%{http_code}' https://api.anthropic.com/ && curl -sS -m 15 -o /dev/null -w ' %{http_code}' https://api.openai.com/",
    );
    if (reach.exit !== 0) {
      throw new Error(`The sandbox has no internet: ${reach.stderr || `curl exit ${reach.exit}`}`);
    }
    const bytes = this.snapshot().pack;
    await this.sandbox<Checkout>(
      [
        ...["checkout", "--branch", branchFor(job), "--base", job.baseCommit],
        ...["--git-name", job.git.name, "--git-email", job.git.email],
      ],
      "Checking out the base commit",
      { stdin: new Blob([bytes]).stream() },
    );
    if (job.ui && job.dev) {
      // The browser is up before the builder's first turn; or-dev runs the dev command.
      await this.must('or-dev command "$DEV"', "Saving the dev command", {
        DEV: job.dev.command,
      });
      if (!job.preview) await this.must("or-viewer", "Starting the browser and viewer");
    }
    return { internet: reach.stdout };
  }

  // A just-started container may not accept exec yet.
  private async waitForExec() {
    for (let attempt = 1; ; attempt += 1) {
      try {
        await this.exec("true");
        return;
      } catch (error) {
        if (attempt >= 30) throw error;
        await scheduler.wait(500);
      }
    }
  }

  // Starts a task. A command runs detached in the container, its output in its own file and the
  // tab's log. An agent turn goes to the role's Herdr tab instead (ctrl run agent), where
  // the interactive Claude Code or Codex takes it (or-agent). When either finishes, the alarm
  // sends the Workflow a `task-<name>` event.
  async startTask(spec: TaskSpec) {
    // The person watching a UI run may click while the run waits for them; the builder gets the
    // browser to itself again for its turn.
    // A failed switch only leaves the person's clicks on, so the turn starts anyway.
    if (spec.log === "builder" && this.job().ui && !this.job().preview) {
      await this.exec("or-viewer input off");
    }
    const task = ["--name", spec.name, "--log", spec.log, "--title", spec.title];
    if (spec.cwd) task.push("--cwd", spec.cwd);
    const agent = spec.agent
      ? [
          "--agent",
          spec.agent,
          ...(spec.fresh ? ["--fresh"] : []),
          ...(spec.verdict ? ["--verdict"] : []),
        ]
      : [];
    // An agent turn takes its agent's login: Claude Code's subscription token, or Codex's newest
    // login.
    const login =
      spec.agent === "claude" ? this.env.CLAUDE_CODE_OAUTH_TOKEN : latestCodexLogin(this.env);
    if (spec.log === "watch") {
      await this.sandbox(["pr-state"], "Clearing the PR's state", { stdin: text("") });
    }
    await this.sandbox<Started>(["task", "start", ...task, ...agent], `Starting ${spec.name}`, {
      stdin: text(spec.agent ? (spec.prompt ?? "") : (spec.command ?? "")),
      env: taskEnv(this.job().baseCommit, spec.agent ? login : undefined),
    });
    this.ctx.storage.sql.exec("INSERT OR REPLACE INTO tasks (name, done) VALUES (?, 0)", spec.name);
    // A new PR watch starts without an earlier watch's PR state and gets GitHub's at the next
    // alarm.
    if (spec.log === "watch") this.set("pr_polled_at", "0");
    await this.ctx.storage.setAlarm(Date.now() + 3000);
    return { started: spec.name };
  }

  async alarm() {
    const pending = this.ctx.storage.sql
      .exec("SELECT name FROM tasks WHERE done = 0")
      .toArray() as { name: string }[];
    if (pending.length === 0) return;
    if (pending.some((task) => task.name.startsWith("edits-"))) await this.pollPr();
    for (const task of pending) {
      let result: TaskResult | null;
      try {
        result = await this.taskResult(task.name);
      } catch (error) {
        result = { exit: -1, tail: "", error: (error as Error).message };
      }
      if (!result) continue;
      this.ctx.storage.sql.exec("UPDATE tasks SET done = 1 WHERE name = ?", task.name);
      const instance = await this.env.RUN_WORKFLOW.get(this.job().runId);
      await instance.sendEvent({ type: `task-${task.name}`, payload: result });
    }
    const left = this.ctx.storage.sql.exec("SELECT count(*) AS n FROM tasks WHERE done = 0").one();
    if (Number(left.n) > 0) await this.ctx.storage.setAlarm(Date.now() + 3000);
  }

  // Null while the task runs.
  private async taskResult(name: string): Promise<TaskResult | null> {
    const state = await this.sandbox<TaskState>(
      ["task", "result", "--name", name],
      `Reading ${name}`,
    );
    if (!state.done) return null;
    const { done, codexLogin: login, ...result } = state;
    if (login && login !== latestCodexLogin(this.env)) codexLogin = login;
    return result;
  }

  // The guidance of a retry answer, with its time. A retry without guidance adds nothing.
  recordGuidance(text?: string) {
    if (!text?.trim()) return;
    this.ctx.storage.sql.exec(
      "INSERT INTO guidance (at, text) VALUES (?, ?)",
      new Date().toISOString().replace(/\.\d+Z$/, "Z"),
      text,
    );
  }

  // What the person asked for during the run, in order: the turns they typed in the builder tab
  // and the guidance of their retry answers.
  async requests(): Promise<PersonRequest[]> {
    const typed = (await this.sandbox<Requests>(["requests"], "Reading the person's requests"))
      .requests;
    const guidance = this.ctx.storage.sql
      .exec("SELECT at, text FROM guidance ORDER BY seq")
      .toArray() as PersonRequest[];
    return [...typed, ...guidance]
      .map((request, index) => ({ request, index }))
      .sort((a, b) => a.request.at.localeCompare(b.request.at) || a.index - b.index)
      .map(({ request }) => ({ at: request.at, text: request.text }));
  }

  // How many turns the person has typed in the builder tab so far.
  async personTurns() {
    return (await this.sandbox<PersonTurns>(["turns"], "Counting the person's turns")).count;
  }

  // The person's answer resolve: the PR watch ends with it.
  // A request for the builder from the person, as if typed in the builder tab: only while the run
  // waits at its PR prompt and the builder is in no turn. It becomes the builder's next turn in
  // its session, and the PR watch takes a turn that changed files through the check and review
  // to the PR, as for a typed request.
  async ask(request: string): Promise<{ asked: string } | { refusal: string; status: number }> {
    if (!request.trim()) return { refusal: "The request is empty.", status: 400 };
    const job = this.job();
    const status = this.get("status") as RunStatus;
    const prompt = this.prompt();
    const later = "ask again when it reaches the PR prompt.";
    if (status !== "pr_open" || prompt?.kind !== "pr") {
      return { refusal: `${job.issue} is ${status.replaceAll("_", " ")}; ${later}`, status: 409 };
    }
    const login =
      job.builder === "claude" ? this.env.CLAUDE_CODE_OAUTH_TOKEN : latestCodexLogin(this.env);
    const asked = await this.sandbox<Asked>(
      ["ask", "--name", `ask-${Date.now()}`, "--agent", job.builder],
      "Passing on the request",
      { stdin: text(request), env: taskEnv(job.baseCommit, login) },
    );
    if ("busy" in asked) {
      return { refusal: `${job.issue}: ${asked.busy}; ask again once it is done.`, status: 409 };
    }
    return asked;
  }

  async requestResolve() {
    await this.sandbox<Record<string, never>>(["request-resolve"], "Passing on resolve");
  }

  // Stops the builder's CLI and keeps it stopped, so nothing the person asks of it edits the
  // checkout during a resolution; the builder tab starts it again after releaseBuilder.
  async holdBuilder() {
    await this.sandbox<Record<string, never>>(["hold-builder"], "Holding the builder tab");
  }

  async releaseBuilder() {
    await this.sandbox<Record<string, never>>(["release-builder"], "Releasing the builder tab");
  }

  // GitHub's mergeable state of the PR, waiting while GitHub still computes it: every 2 seconds,
  // for 90 seconds at most.
  async mergeable(url: string) {
    try {
      return await mergeable(this.github().api, prNumber(url), 2000, Date.now() + 90_000);
    } catch (error) {
      throw new Error(`Asking GitHub if the PR conflicts: ${(error as Error).message}`);
    }
  }

  // Fetches the base branch as GitHub has it, here with the runner's token, and hands its new
  // commits to the sandbox, which merges it into the run's branch without committing, so
  // conflicts stay in the checkout as markers.
  async bringInBase() {
    const job = this.job();
    const { remote } = this.github();
    const what = `Bringing ${job.baseBranch} into the branch`;
    let fetched: Awaited<ReturnType<typeof fetchBranch>>;
    try {
      fetched = await fetchBranch(remote, this.snapshot(), job.baseBranch);
    } catch (error) {
      throw new Error(`${what}: ${(error as Error).message}`);
    }
    if (!fetched.contains) {
      throw new Error(
        `${what}: ${job.baseBranch} on GitHub no longer contains the run's base ${job.baseCommit.slice(0, 7)}, so the run cannot merge it. Close the run with ctrl close --keep-open and dispatch the issue again.`,
      );
    }
    return this.sandbox<BroughtIn>(["bring-in", "--tip", fetched.tip], what, {
      stdin: new Blob([fetched.pack]).stream(),
    });
  }

  // Which of the conflicted files still hold conflict markers.
  async markers(files: string[]) {
    return (
      await this.sandbox<Markers>(["markers"], "Looking for conflict markers", {
        stdin: text(files.join("\n")),
      })
    ).files;
  }

  // Commits the working tree under the run's Conventional Commits header; `message` is the body
  // naming the turn or step. `changed` is false when there was nothing to commit. `agent` is the
  // agent that wrote the changes, named in the commit's Co-Authored-By trailer; none for a merge
  // that applied cleanly.
  async commit(message: string, agent?: Agent) {
    const job = this.job();
    const { commit, changed } = await this.sandbox<Commit>(
      ["commit", ...(agent ? ["--agent", agent] : [])],
      "Committing the candidate",
      { stdin: text(agent ? commitMessage(job, message) : message) },
    );
    return { commit, changed, ahead: commit !== job.baseCommit };
  }

  // The commit the branch is at, recorded before a builder turn.
  async head() {
    return (await this.sandbox<Head>(["head"], "Reading the branch's commit")).commit;
  }

  // The commits a builder turn added to the branch since `from`, and with the PR how many of them
  // GitHub already holds: pushed there from elsewhere. Only the message uses that count, so a
  // failure to reach GitHub leaves it out.
  async moved(from: string, pr?: { url: string; commit: string }) {
    const result = await this.sandbox<Moved>(
      [...["moved", "--from", from], ...(pr ? ["--published", pr.commit] : [])],
      "Reading the builder's commits",
    );
    const { unpublished = [], ...moved } = result;
    if (!pr || !moved.commits.length) return moved;
    try {
      const { api } = this.github();
      const onPr = (await api.get(prNumber(pr.url))).head;
      if (onPr === pr.commit) return { ...moved, onGithub: 0 };
      let onGithub = 0;
      for (const commit of unpublished) if (await api.contains(onPr, commit)) onGithub += 1;
      return { ...moved, onGithub };
    } catch {
      return moved;
    }
  }

  // Before a check: the checkout must be exactly the candidate the check verifies.
  async verifyCandidate(commit: string) {
    await this.sandbox<Verified>(
      ["verify", "--commit", commit],
      "The builder checkout changed after submission. Restore the submitted revision before retrying",
    );
  }

  // After a check: HEAD must still be the candidate. Files the check wrote, such as formatter
  // output, go to a git stash so the checkout stays the verified candidate and nothing is lost.
  // Returns the paths it stashed.
  async settleAfterCheck(commit: string, name: string) {
    const { stashed } = await this.sandbox<Settled>(
      ["settle", "--commit", commit, "--name", `files written by ${name}`],
      "The builder checkout changed during the check. Restore the candidate before retrying",
    );
    return stashed;
  }

  // Abandoning a round after the PR opened: the checkout goes back to the published commit.
  async restore(commit: string) {
    await this.sandbox<Restored>(
      ["restore", "--commit", commit],
      "Restoring the published revision",
    );
  }

  // A separate checkout of the candidate for the reviewer.
  async reviewCheckout(name: string, commit: string) {
    const { dir } = await this.sandbox<ReviewCheckout>(
      ["review-checkout", "--name", name, "--commit", commit],
      "Checking out the candidate for review",
    );
    return dir;
  }

  // Before a preview: the browser and viewer are running, and so is the dev server, which the
  // builder normally started with or-dev and left the page open on. Neither is started twice.
  // Then the person watching can click through the app until the next builder turn.
  async openPreview() {
    if (!this.job().dev) throw new Error("This project has no dev command.");
    const device = !!this.job().preview;
    if (!device) await this.must("or-viewer", "Starting the browser and viewer");
    await this.must("or-dev start", "Starting the dev server");
    if (!device) await this.must("or-viewer input on", "Letting the viewer click");
    return { viewer: this.view()!.viewer };
  }

  // The visible browser's page tabs, front first, each with the HTTP status Chromium got for it
  // (from its own navigation timing, not a second request): why they are not all loaded pages, or
  // null when they are. `unchecked` when the DevTools endpoint does not answer.
  async browserTabs() {
    const script = `
      const list = await (await fetch("http://127.0.0.1:9222/json/list")).json();
      const status = (target) => new Promise((resolve) => {
        if (!/^https?:/.test(target.url)) return resolve({});
        const socket = new WebSocket(target.webSocketDebuggerUrl);
        const timer = setTimeout(() => { socket.close(); resolve({}); }, 5000);
        socket.onopen = () => socket.send(JSON.stringify({ id: 1, method: "Runtime.evaluate",
          params: { expression: "({ status: performance.getEntriesByType('navigation')[0]?.responseStatus, ready: document.readyState === 'complete' })", returnByValue: true } }));
        socket.onmessage = (event) => { clearTimeout(timer); socket.close();
          resolve(JSON.parse(event.data).result?.result?.value ?? {}); };
        socket.onerror = () => { clearTimeout(timer); resolve({}); };
      });
      const pages = list.filter((target) => target.type === "page");
      console.log(JSON.stringify(await Promise.all(pages.map(async (target) =>
        ({ type: target.type, url: target.url, ...(await status(target)) })))));`;
    const address = await this.exec("or-dev url");
    const result = await this.exec('node --input-type=module -e "$SCRIPT"', {
      env: { SCRIPT: script },
    });
    let tabs: BrowserTab[];
    try {
      tabs = JSON.parse(result.stdout) as BrowserTab[];
    } catch {
      return { unchecked: true, problem: null as string | null, address: address.stdout };
    }
    return {
      unchecked: false,
      problem: tabsProblem(tabs, address.stdout),
      address: address.stdout,
    };
  }

  // The viewer, for /view/<run id>/<token>/…: noVNC's page, its files, and its WebSocket, from
  // or-viewer's websockify in the sandbox. The bare link opens the noVNC client; x11vnc decides
  // whether its clicks reach the browser (or-viewer input on|off). It is the
  // object's fetch handler, not an RPC method, because a WebSocket cannot cross RPC.
  override async fetch(request: Request) {
    const url = new URL(request.url);
    // workerd sets x-or-socket from the socket a request came in on, so only preview.sock's
    // requests are the device preview's.
    if (request.headers.get("x-or-socket") === "preview") return this.previewFetch(request, url);
    const [, , , token = "", ...path] = url.pathname.split("/");
    const rest = path.join("/");
    const job = this.get("job");
    if (
      !job ||
      !(JSON.parse(job) as Job).ui ||
      (JSON.parse(job) as Job).preview ||
      token !== this.get("viewer_token")
    ) {
      return new Response("No such viewer.\n", { status: 404 });
    }
    if (rest === "") {
      const base = url.pathname.replace(/\/?$/, "/").slice(1);
      const query = new URLSearchParams({
        autoconnect: "1",
        view_only: "0",
        resize: "scale",
        reconnect: "1",
        show_dot: "1",
        path: `${base}websockify`,
      });
      // A path without the origin, which a tunnel would rewrite.
      return new Response(null, {
        status: 302,
        headers: { location: `/${base}vnc.html?${query}` },
      });
    }
    const container = this.container();
    if (!container.running) return new Response("The sandbox is not running.\n", { status: 503 });
    return container
      .getTcpPort(viewerPort)
      .fetch(`http://localhost:${viewerPort}/${rest}${url.search}`, request);
  }

  // The device preview: HTTP and WebSocket at the root path to the port the recipe declared in
  // the sandbox, for a run whose job has a preview.
  private previewFetch(request: Request, url: URL) {
    const job = this.get("job");
    const preview = job ? (JSON.parse(job) as Job).preview : undefined;
    if (!preview) return new Response("No device preview.\n", { status: 404 });
    const container = this.container();
    if (!container.running) return new Response("The sandbox is not running.\n", { status: 503 });
    return container
      .getTcpPort(preview.port)
      .fetch(`http://localhost:${preview.port}${url.pathname}${url.search}`, request);
  }

  // Pushes the verified commit to the run's branch and opens or finds its PR, from here with the
  // runner's token: the sandbox hands over the run's commits as a pack and never sees the token.
  async publish(commit: string, steps: string[], expectedUrl?: string, minor: Finding[] = []) {
    const job = this.job();
    this.set("publish_candidate", commit);
    const { api, remote } = this.github();
    const body = pullRequestBody(
      job,
      steps,
      await this.requests(),
      {
        GITHUB_TOKEN: this.env.GITHUB_TOKEN,
        CLAUDE_CODE_OAUTH_TOKEN: this.env.CLAUDE_CODE_OAUTH_TOKEN,
        CODEX_AUTH_JSON: latestCodexLogin(this.env),
        // The login the run started with: a reviewer may have quoted its tokens before Codex
        // refreshed the login.
        CODEX_AUTH_JSON_START: this.env.CODEX_AUTH_JSON,
      },
      minor,
    );
    let published: Published;
    try {
      published = await publish(
        {
          github: api,
          contained: async (inside, commits) =>
            (
              await this.sandbox<Contained>(
                ["contained", "--commit", inside],
                "Reading the branch's history",
                { stdin: text(commits.join("\n")) },
              )
            ).commits,
          push: async (pushed, branch, force) => {
            const pack = await this.sandboxBytes(
              ["pack", "--base", job.baseCommit, "--commit", pushed],
              "Packing the run's commits",
            );
            await pushCommit(remote, this.snapshot(), pack, pushed, branch, force);
          },
        },
        {
          branch: branchFor(job),
          base: job.baseBranch,
          baseCommit: job.baseCommit,
          commit,
          title: pullRequestTitle(job),
          body,
          email: job.git.email,
        },
        expectedUrl,
      );
    } catch (error) {
      throw new Error(`Publishing the PR: ${(error as Error).message}`);
    }
    this.set("pr_url", published.url);
    this.set("published_commit", commit);
    return { url: published.url, commit, pushed: published.pushed };
  }

  // While the PR watch runs, the PR's state as GitHub has it goes into the sandbox for the watch
  // every 30 seconds: whether it merged, and whether it conflicts with staging. A failure to
  // reach GitHub leaves the last state, and the next poll asks again.
  private async pollPr() {
    const url = this.get("pr_url");
    const last = Number(this.get("pr_polled_at") ?? 0);
    if (!url || Date.now() - last < prPollMs) return;
    this.set("pr_polled_at", String(Date.now()));
    try {
      const pr = await this.github().api.get(prNumber(url));
      const state = { merged: pr.merged, conflicts: pr.mergeable === null ? null : !pr.mergeable };
      await this.sandbox(["pr-state"], "Passing on the PR's state", {
        stdin: text(JSON.stringify(state)),
      });
    } catch {}
  }

  async verifyFinish() {
    if (this.get("finish_verified")) return this.get("finish_branch") ?? "";
    if (this.get("finishing")) throw new Error("The run is finishing.");
    const at = this.sequence();
    if (!this.get("publish_candidate"))
      throw new Error("The run has not attempted publication yet.");
    if (!this.finishable())
      throw new Error("Wait for the run to reach a prompt once its PR is open.");
    const job = this.job();
    const expected = this.get("pr_url") ?? "";
    const target = { branch: branchFor(job), base: job.baseBranch };
    const { api } = this.github();
    const stale = () => at !== this.sequence() || this.get("answered_gate") === String(at);
    const changed = new Error("The run changed while checking its PR. Try again.");
    // At a gate the round it waits on is unpublished. Once the PR merged and the gate has not
    // moved, that round is dropped; the answers are held off while the sandbox is reset.
    const status = this.get("status");
    const atGate =
      status === "awaiting_decision" ||
      status === "awaiting_recovery" ||
      status === "awaiting_ui_review";
    const published = this.get("published_commit");
    // Only the request that set the flag clears it.
    let holding = false;
    const finishing = (error: unknown) =>
      new Error(`Finishing the run: ${(error as Error).message}`);
    try {
      let merged: string;
      try {
        // GitHub is asked once, here, and at a gate the published commit is checked to be in the
        // merged head, all before anything is dropped.
        merged = await mergedHead(api, target, expected, atGate && published ? published : "");
      } catch (error) {
        throw finishing(error);
      }
      if (atGate && published) {
        if (stale() || this.get("finishing")) throw changed;
        this.set("finishing", "yes");
        holding = true;
        await this.restore(published);
      }
      const sandbox = await this.sandbox<Status>(["status"], "Finishing the run");
      let finished: Finished;
      try {
        finished = await finish(api, target, sandbox, merged, branchFor(job));
      } catch (error) {
        throw finishing(error);
      }
      if (!holding && stale()) throw changed;
      this.set("finish_branch", finished.branch.message);
      this.set("finish_verified", "yes");
      return finished.branch.message;
    } finally {
      if (holding) this.set("finishing", "");
    }
  }

  async destroy() {
    const container = this.container();
    if (container.running) await container.destroy();
    return { destroyed: true };
  }
}
