// GitHub's REST API for one run's repository, from the Run object with the runner's token: the
// run's PR, commit comparisons, and its branch. Only what the run needs; it never merges.
// https://docs.github.com/en/rest/pulls/pulls, /rest/commits/commits#compare-two-commits,
// /rest/git/refs.

export type Pull = {
  number: number;
  url: string;
  open: boolean;
  merged: boolean;
  head: string;
  // The PR comes from a fork, not from the run's own branch.
  fork: boolean;
  draft: boolean;
  nodeId: string;
  body: string;
  // GitHub's mergeable state: null while it computes it.
  mergeable: boolean | null;
};

export type Compared = {
  // Of `head` against `base`: ahead or identical means `base` is in `head`.
  status: "ahead" | "behind" | "diverged" | "identical";
  // The commits in `head` that `base` does not have, oldest first.
  commits: { sha: string; name: string; email: string; subject: string }[];
};

type RawPull = {
  number: number;
  html_url: string;
  state: string;
  merged_at: string | null;
  merged?: boolean;
  head: { ref: string; sha: string; repo: { full_name: string } | null };
  draft?: boolean;
  node_id: string;
  body: string | null;
  mergeable?: boolean | null;
};

export class GitHub {
  private readonly api: string;
  private readonly repo: string;
  private readonly token: string;

  constructor(api: string, repo: string, token: string) {
    this.api = api;
    this.repo = repo;
    this.token = token;
  }

  private async call<T>(method: string, path: string, body?: unknown): Promise<T> {
    return (await this.request<T>(method, path, body, false)) as T;
  }

  // The same, answering undefined when GitHub does not have what was asked for.
  private async maybe<T>(method: string, path: string) {
    return this.request<T>(method, path, undefined, true);
  }

  private async request<T>(
    method: string,
    path: string,
    body: unknown,
    missing: boolean,
  ): Promise<T | undefined> {
    const response = await fetch(`${this.api}${path}`, {
      method,
      headers: {
        accept: "application/vnd.github+json",
        authorization: `Bearer ${this.token}`,
        "user-agent": "orchestrator-runner",
        "x-github-api-version": "2022-11-28",
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (missing && (response.status === 404 || response.status === 422)) return undefined;
    if (!response.ok) {
      const text = await response.text();
      let message = text;
      try {
        message = (JSON.parse(text) as { message?: string }).message ?? text;
      } catch {}
      throw new Error(`GitHub answered ${response.status} to ${method} ${path}: ${message}`);
    }
    return response.status === 204 ? (undefined as T) : ((await response.json()) as T);
  }

  private pull(raw: RawPull): Pull {
    return {
      number: raw.number,
      url: raw.html_url,
      open: raw.state === "open",
      merged: raw.merged ?? raw.merged_at !== null,
      head: raw.head.sha,
      fork: raw.head.repo?.full_name !== this.repo,
      draft: raw.draft ?? false,
      nodeId: raw.node_id,
      body: raw.body ?? "",
      mergeable: raw.mergeable ?? null,
    };
  }

  // The PRs from `branch` into `base`, newest first.
  async pulls(branch: string, base: string, state: "all" | "closed" = "all") {
    const owner = this.repo.split("/")[0];
    const query = new URLSearchParams({ head: `${owner}:${branch}`, base, state, per_page: "50" });
    const raw = await this.call<RawPull[]>("GET", `/repos/${this.repo}/pulls?${query}`);
    return raw.map((pull) => this.pull(pull));
  }

  // One PR, with its mergeable state.
  async get(number: number) {
    return this.pull(await this.call<RawPull>("GET", `/repos/${this.repo}/pulls/${number}`));
  }

  async create(pr: { title: string; branch: string; base: string; body: string }) {
    const raw = await this.call<RawPull>("POST", `/repos/${this.repo}/pulls`, {
      title: pr.title,
      head: pr.branch,
      base: pr.base,
      body: pr.body,
      draft: false,
    });
    return this.pull(raw);
  }

  async setBody(number: number, body: string) {
    await this.call("PATCH", `/repos/${this.repo}/pulls/${number}`, { body });
  }

  // A draft PR becomes ready for review. REST cannot do it; GraphQL can.
  async markReady(nodeId: string) {
    const answer = await this.call<{ errors?: { message: string }[] }>("POST", "/graphql", {
      query:
        "mutation($id: ID!) { markPullRequestReadyForReview(input: { pullRequestId: $id }) { clientMutationId } }",
      variables: { id: nodeId },
    });
    if (answer?.errors?.length) throw new Error(answer.errors.map((e) => e.message).join("; "));
  }

  // `head` compared with `base`; undefined when GitHub does not have one of them.
  async compare(base: string, head: string): Promise<Compared | undefined> {
    const raw = await this.maybe<{
      status: Compared["status"];
      commits: {
        sha: string;
        commit: { author: { name: string; email: string } | null; message: string };
      }[];
    }>("GET", `/repos/${this.repo}/compare/${base}...${head}`);
    if (!raw) return undefined;
    return {
      status: raw.status,
      commits: raw.commits.map((commit) => ({
        sha: commit.sha,
        name: commit.commit.author?.name ?? "",
        email: commit.commit.author?.email ?? "",
        subject: commit.commit.message.split("\n")[0] ?? "",
      })),
    };
  }

  // Whether `ancestor` is in `commit`, as GitHub has them; false when GitHub lacks either.
  async contains(commit: string, ancestor: string) {
    if (commit === ancestor) return true;
    const compared = await this.compare(ancestor, commit);
    return compared?.status === "ahead" || compared?.status === "identical";
  }

  // The commit a branch points at, or "" when it does not exist.
  async branchHead(branch: string) {
    const ref = await this.maybe<{ object: { sha: string } }>(
      "GET",
      `/repos/${this.repo}/git/ref/heads/${branch}`,
    );
    return ref?.object.sha ?? "";
  }

  async deleteBranch(branch: string) {
    await this.call("DELETE", `/repos/${this.repo}/git/refs/heads/${branch}`);
  }
}
