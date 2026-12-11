// GitHub for the runner's tests, on the host: real git over HTTP (git http-backend) for its bare
// repositories, and the part of the REST API the Run object calls, keeping pull requests in
// memory. Both check the token. The tests drive it: merge a PR, make one conflict, refuse to
// create one.
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

export type FakePull = {
  number: number;
  url: string;
  repo: string;
  head: string;
  base: string;
  title: string;
  body: string;
  draft: boolean;
  state: "open" | "closed";
  // The head when it merged.
  merged?: string;
  // Overrides the computed mergeable state; null while "GitHub computes it".
  mergeable?: boolean | null;
  // The token of the request that created it.
  token: string;
};

export type FakeGitHub = Awaited<ReturnType<typeof fakeGitHub>>;

const read = (request: IncomingMessage) =>
  new Promise<Buffer>((resolve) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => resolve(Buffer.concat(chunks)));
  });

export const fakeGitHub = async (token = "test-github-token") => {
  const root = mkdtempSync(join(tmpdir(), "or-fake-github-"));
  const pulls: FakePull[] = [];
  // Every API request, as "<method> <path>", and every git request's service.
  const requests: string[] = [];
  let refuseCreate = false;

  const repoPath = (repo: string) => join(root, `${repo}.git`);
  const git = (repo: string, args: string[]) => {
    const result = spawnSync("git", args, { cwd: repoPath(repo), encoding: "utf8" });
    return { ok: result.status === 0, out: result.stdout.trim(), status: result.status };
  };
  const repository = (repo: string) => {
    mkdirSync(repoPath(repo), { recursive: true });
    if (
      !git(repo, ["rev-parse", "--git-dir"]).ok ||
      !git(repo, ["config", "http.receivepack"]).ok
    ) {
      execFileSync("git", ["init", "-q", "--bare", "-b", "staging", repoPath(repo)]);
      git(repo, ["config", "http.receivepack", "true"]);
      // A shallow checkout's first push to an empty repository brings the base without history.
      git(repo, ["config", "receive.shallowUpdate", "true"]);
    }
    return repoPath(repo);
  };
  const branchHead = (repo: string, branch: string) => {
    const head = git(repo, ["rev-parse", "-q", "--verify", `refs/heads/${branch}^{commit}`]);
    return head.ok ? head.out : "";
  };
  const exists = (repo: string, commit: string) =>
    git(repo, ["cat-file", "-e", `${commit}^{commit}`]).ok;
  const mergeableOf = (pull: FakePull) => {
    if (pull.mergeable !== undefined) return pull.mergeable;
    const result = git(pull.repo, [
      "merge-tree",
      "--write-tree",
      `refs/heads/${pull.base}`,
      `refs/heads/${pull.head}`,
    ]);
    return result.status === 0;
  };
  const view = (pull: FakePull) => ({
    number: pull.number,
    html_url: pull.url,
    node_id: `PR_${pull.repo}_${pull.number}`,
    state: pull.state,
    merged: pull.merged !== undefined,
    merged_at: pull.merged ? "2026-12-09T00:00:00Z" : null,
    draft: pull.draft,
    title: pull.title,
    body: pull.body,
    head: {
      ref: pull.head,
      sha: pull.merged ?? branchHead(pull.repo, pull.head),
      repo: { full_name: pull.repo },
    },
    base: { ref: pull.base },
    mergeable: pull.state === "open" ? mergeableOf(pull) : null,
  });

  const json = (response: ServerResponse, status: number, body?: unknown) => {
    response.writeHead(status, { "content-type": "application/json" });
    response.end(body === undefined ? "" : JSON.stringify(body));
  };

  const api = async (request: IncomingMessage, response: ServerResponse, url: URL) => {
    if (request.headers.authorization !== `Bearer ${token}`) {
      return json(response, 401, { message: "Bad credentials" });
    }
    const method = request.method ?? "GET";
    const path = url.pathname.slice("/api".length);
    requests.push(`${method} ${path}`);
    const body =
      method === "GET"
        ? {}
        : (JSON.parse((await read(request)).toString() || "{}") as Record<string, unknown>);
    if (method === "POST" && path === "/graphql") {
      const id = (body.variables as { id: string }).id;
      const pull = pulls.find((p) => `PR_${p.repo}_${p.number}` === id);
      if (pull) pull.draft = false;
      return json(response, 200, { data: {} });
    }
    const match = path.match(/^\/repos\/([^/]+\/[^/]+)(\/.*)$/);
    if (!match) return json(response, 404, { message: "Not Found" });
    const [, repo, rest] = match;
    if (rest === "/pulls" && method === "GET") {
      const head = url.searchParams.get("head")?.split(":")[1];
      const base = url.searchParams.get("base");
      const state = url.searchParams.get("state") ?? "open";
      return json(
        response,
        200,
        pulls
          .filter(
            (p) => p.repo === repo && (!head || p.head === head) && (!base || p.base === base),
          )
          .filter((p) => state === "all" || p.state === state)
          .map(view)
          .reverse(),
      );
    }
    if (rest === "/pulls" && method === "POST") {
      if (refuseCreate) return json(response, 422, { message: "GitHub refused to create the PR" });
      if (!branchHead(repo, String(body.head))) {
        return json(response, 422, { message: `No branch ${String(body.head)}` });
      }
      // Numbered per repository, as GitHub does.
      const number = pulls.filter((p) => p.repo === repo).length + 1;
      const pull: FakePull = {
        number,
        url: `https://github.test/${repo}/pull/${number}`,
        repo,
        head: String(body.head),
        base: String(body.base),
        title: String(body.title),
        body: String(body.body ?? ""),
        draft: body.draft === true,
        state: "open",
        token,
      };
      pulls.push(pull);
      return json(response, 201, view(pull));
    }
    const one = rest.match(/^\/pulls\/(\d+)$/);
    if (one) {
      const pull = pulls.find((p) => p.repo === repo && p.number === Number(one[1]));
      if (!pull) return json(response, 404, { message: "Not Found" });
      if (method === "PATCH" && typeof body.body === "string") pull.body = body.body;
      return json(response, 200, view(pull));
    }
    const compare = rest.match(/^\/compare\/([0-9a-f]+)\.\.\.([0-9a-f]+)$/);
    if (compare) {
      const [, base, head] = compare;
      if (!exists(repo, base) || !exists(repo, head))
        return json(response, 404, { message: "Not Found" });
      const mergeBase = git(repo, ["merge-base", base, head]).out;
      const status =
        base === head
          ? "identical"
          : mergeBase === base
            ? "ahead"
            : mergeBase === head
              ? "behind"
              : "diverged";
      const range = mergeBase ? `${mergeBase}..${head}` : head;
      const log = git(repo, ["log", "--reverse", "--format=%H%x00%an%x00%ae%x00%s", range]).out;
      const commits = log
        .split("\n")
        .filter(Boolean)
        .map((line) => {
          const [sha, name, email, subject] = line.split("\0");
          return { sha, commit: { author: { name, email }, message: subject } };
        });
      return json(response, 200, { status, commits });
    }
    const ref = rest.match(/^\/git\/refs?\/heads\/(.+)$/);
    if (ref) {
      const branch = ref[1];
      const sha = branchHead(repo, branch);
      if (!sha) return json(response, 404, { message: "Not Found" });
      if (method === "DELETE") {
        git(repo, ["update-ref", "-d", `refs/heads/${branch}`]);
        return json(response, 204);
      }
      return json(response, 200, { ref: `refs/heads/${branch}`, object: { sha } });
    }
    return json(response, 404, { message: "Not Found" });
  };

  // Smart HTTP through git http-backend, with the token as Basic auth's password.
  const gitHttp = async (request: IncomingMessage, response: ServerResponse, url: URL) => {
    const auth = Buffer.from(
      (request.headers.authorization ?? "").replace(/^Basic /, ""),
      "base64",
    ).toString();
    if (auth !== `x-access-token:${token}`) {
      response.writeHead(401, { "www-authenticate": 'Basic realm="GitHub"' });
      return response.end();
    }
    const path = url.pathname.slice("/git".length);
    const repo = path.match(/^\/([^/]+\/[^/]+)\.git\//)?.[1];
    if (repo) repository(repo);
    requests.push(`git ${url.searchParams.get("service") ?? path.split("/").pop()}`);
    const input = await read(request);
    const cgi = spawn("git", ["http-backend"], {
      env: {
        ...process.env,
        GIT_PROJECT_ROOT: root,
        GIT_HTTP_EXPORT_ALL: "1",
        PATH_INFO: path,
        QUERY_STRING: url.search.slice(1),
        REQUEST_METHOD: request.method ?? "GET",
        CONTENT_TYPE: request.headers["content-type"] ?? "",
        CONTENT_LENGTH: String(input.length),
        REMOTE_USER: "x-access-token",
      },
    });
    cgi.stdin.end(input);
    const chunks: Buffer[] = [];
    cgi.stdout.on("data", (chunk: Buffer) => chunks.push(chunk));
    cgi.on("close", () => {
      const output = Buffer.concat(chunks);
      const split = output.indexOf("\r\n\r\n");
      const headers: Record<string, string> = {};
      let status = 200;
      for (const line of output.subarray(0, split).toString().split("\r\n")) {
        const at = line.indexOf(":");
        const name = line.slice(0, at);
        const value = line.slice(at + 1).trim();
        if (name.toLowerCase() === "status") status = Number.parseInt(value, 10);
        else headers[name] = value;
      }
      response.writeHead(status, headers);
      response.end(output.subarray(split + 4));
    });
  };

  const server = createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://fake");
    const handle = url.pathname.startsWith("/git/") ? gitHttp : api;
    handle(request, response, url).catch((error: Error) =>
      json(response, 500, { message: error.message }),
    );
  });
  // On every address, so a container can reach it through the host too.
  await new Promise<void>((resolve) => server.listen(0, "0.0.0.0", resolve));
  const port = (server.address() as { port: number }).port;
  const origin = `http://127.0.0.1:${port}`;

  return {
    port,
    api: `${origin}/api`,
    git: `${origin}/git`,
    requests,
    // The PRs of one repository, oldest first.
    pulls: (repo: string) => pulls.filter((p) => p.repo === repo),
    // A repository's bare folder, created empty if needed.
    repository,
    branchHead,
    // A file on a branch.
    file: (repo: string, branch: string, path: string) =>
      git(repo, ["show", `${branch}:${path}`]).out,
    // Puts `commit` from the repository at `from` on `branch`, as a push from a full clone does.
    seed: (repo: string, from: string, commit: string, branch = "staging") => {
      repository(repo);
      execFileSync(
        "git",
        ["push", "-q", "--force", repoPath(repo), `${commit}:refs/heads/${branch}`],
        { cwd: from },
      );
    },
    // Merges the PR as GitHub's merge button would: a merge commit on the base branch.
    merge: (repo: string, number: number) => {
      const pull = pulls.find((p) => p.repo === repo && p.number === number);
      if (!pull) throw new Error(`No PR ${number}`);
      const head = branchHead(pull.repo, pull.head);
      const base = branchHead(pull.repo, pull.base);
      const tree = git(pull.repo, ["merge-tree", "--write-tree", base, head]).out.split("\n")[0];
      const merge = execFileSync(
        "git",
        ["commit-tree", tree, "-p", base, "-p", head, "-m", `Merge pull request #${number}`],
        {
          cwd: repoPath(pull.repo),
          encoding: "utf8",
          env: {
            ...process.env,
            GIT_AUTHOR_NAME: "GitHub",
            GIT_AUTHOR_EMAIL: "noreply@github.com",
            GIT_COMMITTER_NAME: "GitHub",
            GIT_COMMITTER_EMAIL: "noreply@github.com",
          },
        },
      ).trim();
      git(pull.repo, ["update-ref", `refs/heads/${pull.base}`, merge]);
      pull.state = "closed";
      pull.merged = head;
      return { merge, head };
    },
    setMergeable: (repo: string, number: number, mergeable: boolean | null | undefined) => {
      const pull = pulls.find((p) => p.repo === repo && p.number === number);
      if (pull) pull.mergeable = mergeable;
    },
    refuseCreate: (refuse: boolean) => {
      refuseCreate = refuse;
    },
    close: async () => {
      await new Promise((resolve) => server.close(resolve));
      rmSync(root, { recursive: true, force: true });
    },
  };
};
