// A filesystem in memory, for isomorphic-git in the Run object: a Worker has no disk. Only the
// promise API isomorphic-git calls (https://isomorphic-git.org/docs/en/fs), with Node's error
// codes, which it checks. Each GitHub operation builds a fresh one and drops it.

type Entry = { kind: "file"; data: Uint8Array; mtimeMs: number } | { kind: "dir"; mtimeMs: number };

const failure = (code: string, path: string) =>
  Object.assign(new Error(`${code}: ${path}`), { code, path });

const normal = (path: string) => {
  const parts: string[] = [];
  for (const part of path.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") parts.pop();
    else parts.push(part);
  }
  return `/${parts.join("/")}`;
};

const parent = (path: string) => path.slice(0, path.lastIndexOf("/")) || "/";

export const memoryFs = () => {
  const entries = new Map<string, Entry>([["/", { kind: "dir", mtimeMs: Date.now() }]]);
  const at = (path: string) => {
    const entry = entries.get(normal(path));
    if (!entry) throw failure("ENOENT", path);
    return entry;
  };
  const stats = (entry: Entry) => ({
    type: entry.kind,
    mode: entry.kind === "dir" ? 0o40755 : 0o100644,
    size: entry.kind === "file" ? entry.data.byteLength : 0,
    ino: 0,
    mtimeMs: entry.mtimeMs,
    ctimeMs: entry.mtimeMs,
    uid: 1,
    gid: 1,
    dev: 1,
    isFile: () => entry.kind === "file",
    isDirectory: () => entry.kind === "dir",
    isSymbolicLink: () => false,
  });
  const mkdirs = (path: string) => {
    const full = normal(path);
    if (entries.get(full)?.kind === "dir") return;
    if (entries.has(full)) throw failure("EEXIST", path);
    mkdirs(parent(full));
    entries.set(full, { kind: "dir", mtimeMs: Date.now() });
  };
  const promises = {
    async readFile(path: string, options?: { encoding?: string } | string) {
      const entry = at(path);
      if (entry.kind !== "file") throw failure("EISDIR", path);
      const encoding = typeof options === "string" ? options : options?.encoding;
      return encoding ? new TextDecoder().decode(entry.data) : entry.data;
    },
    async writeFile(path: string, data: Uint8Array | string) {
      const full = normal(path);
      if (entries.get(parent(full))?.kind !== "dir") throw failure("ENOENT", path);
      if (entries.get(full)?.kind === "dir") throw failure("EISDIR", path);
      const bytes =
        typeof data === "string" ? new TextEncoder().encode(data) : new Uint8Array(data);
      entries.set(full, { kind: "file", data: bytes, mtimeMs: Date.now() });
    },
    async unlink(path: string) {
      if (at(path).kind !== "file") throw failure("EISDIR", path);
      entries.delete(normal(path));
    },
    async readdir(path: string) {
      const full = normal(path);
      if (at(path).kind !== "dir") throw failure("ENOTDIR", path);
      const prefix = full === "/" ? "/" : `${full}/`;
      return [...entries.keys()]
        .filter(
          (key) =>
            key !== full && key.startsWith(prefix) && !key.slice(prefix.length).includes("/"),
        )
        .map((key) => key.slice(prefix.length));
    },
    async mkdir(path: string, options?: { recursive?: boolean }) {
      const full = normal(path);
      if (options?.recursive) return mkdirs(full);
      if (entries.has(full)) throw failure("EEXIST", path);
      if (entries.get(parent(full))?.kind !== "dir") throw failure("ENOENT", path);
      entries.set(full, { kind: "dir", mtimeMs: Date.now() });
    },
    async rmdir(path: string) {
      const full = normal(path);
      if (at(path).kind !== "dir") throw failure("ENOTDIR", path);
      if ((await promises.readdir(full)).length) throw failure("ENOTEMPTY", path);
      entries.delete(full);
    },
    async stat(path: string) {
      return stats(at(path));
    },
    async lstat(path: string) {
      return stats(at(path));
    },
    async readlink(path: string): Promise<never> {
      throw failure("EINVAL", path);
    },
    async symlink(_target: string, path: string): Promise<never> {
      throw failure("EPERM", path);
    },
    async chmod() {},
  };
  return { promises };
};
