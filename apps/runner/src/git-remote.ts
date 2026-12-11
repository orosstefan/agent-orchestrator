// Git's network side of a run, done in the Run object with isomorphic-git in memory, so the token
// never enters the sandbox. Every operation starts from the run's base snapshot: the pack of the
// base commit that dispatch submitted, marked shallow, so no history is ever needed. The token
// goes only into the Authorization header of the requests to GitHub, never into a URL, file, or
// message.
import git from "isomorphic-git";
import http from "isomorphic-git/http/web";
import { memoryFs } from "./memory-fs.ts";

export type Remote = { url: string; token: string };

const dir = "/repo";
const gitdir = `${dir}/.git`;
const baseRef = "refs/or/base";

const headers = (token: string) => ({
  Authorization: `Basic ${btoa(`x-access-token:${token}`)}`,
});

// A repository in memory holding the base snapshot and `packs`, with the base marked shallow.
const repository = async (base: string, basePack: Uint8Array, packs: Uint8Array[] = []) => {
  const fs = memoryFs();
  await git.init({ fs, dir, defaultBranch: "or-base" });
  for (const [index, pack] of [basePack, ...packs].entries()) {
    const filepath = `.git/objects/pack/pack-${index}.pack`;
    await fs.promises.writeFile(`${dir}/${filepath}`, pack);
    await git.indexPack({ fs, dir, filepath });
  }
  await fs.promises.writeFile(`${gitdir}/shallow`, `${base}\n`);
  await git.writeRef({ fs, dir, ref: baseRef, value: base, force: true });
  return fs;
};

// Pushes `commit` to `branch`. `pack` holds the run's objects since the base, as the sandbox
// wrote them; `force` replaces a branch that does not lead to `commit`. Fails with GitHub's
// answer when the push is refused.
export const pushCommit = async (
  remote: Remote,
  snapshot: { base: string; pack: Uint8Array },
  pack: Uint8Array,
  commit: string,
  branch: string,
  force: boolean,
) => {
  const fs = await repository(snapshot.base, snapshot.pack, [pack]);
  const ref = `refs/heads/${branch}`;
  await git.writeRef({ fs, dir, ref, value: commit, force: true });
  const result = await git.push({
    fs,
    http,
    dir,
    url: remote.url,
    ref,
    remoteRef: ref,
    force,
    headers: headers(remote.token),
  });
  const answer = result.refs?.[ref];
  if (!result.ok || (answer && !answer.ok)) {
    throw new Error(`GitHub refused the push to ${branch}: ${answer?.error || result.error}`);
  }
};

// Fetches `branch` as GitHub has it. Returns its tip, whether it still contains the base, and
// the pack GitHub sent: the branch's commits since the base, for the sandbox to merge.
export const fetchBranch = async (
  remote: Remote,
  snapshot: { base: string; pack: Uint8Array },
  branch: string,
) => {
  const fs = await repository(snapshot.base, snapshot.pack);
  const fetched = await git.fetch({
    fs,
    http,
    dir,
    url: remote.url,
    ref: branch,
    remoteRef: branch,
    singleBranch: true,
    tags: false,
    headers: headers(remote.token),
  });
  const tip = fetched.fetchHead;
  if (!tip) throw new Error(`${branch} is not on GitHub.`);
  const contains =
    tip === snapshot.base ||
    (await git
      .isDescendent({ fs, dir, oid: tip, ancestor: snapshot.base, depth: -1 })
      .catch(() => false));
  // isomorphic-git leaves the pack it received in the repository and names it, untyped.
  const packfile = (fetched as { packfile?: string }).packfile;
  const pack = packfile
    ? ((await fs.promises.readFile(`${gitdir}/${packfile}`)) as Uint8Array)
    : new Uint8Array();
  return { tip, contains, pack };
};
