import { isUtf8 } from "node:buffer";
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, readdir, realpath, rename, rm, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

export const maxBytes = 384 * 1024;
export const digest = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
export type Version = string | null; // null 仅表示已确认不存在，undefined 表示不可观察。

export function allowed(path: string, secrets: boolean) {
  if (!path || path.includes("\0") || path.includes("\\") ||
      path.split("/").some(p => !p || p === "." || p === ".." || p.toLowerCase() === ".git")) return false;
  if (/(^|\/)(\.envrc|\.mcp\.json|\.claude\/settings[^/]*\.json|\.codex\/(config[^/]*\.toml|hooks\.json)|\.gemini\/settings\.json|\.pi\/(extensions|settings\.json)|\.opencode\/(plugins?|opencode\.jsonc?)|opencode\.jsonc?)(\/|$)/i.test(path)) return false;
  return secrets || !/(^|\/)(\.env[^/]*|\.npmrc|\.netrc|\.pypirc|\.ssh|\.aws|\.git-credentials|id_(rsa|ecdsa|ed25519|dsa)|credentials[^/]*|secrets?\.[^/]+|[^/]+\.(pem|key|p12|pfx))(\/|$)/i.test(path);
}

export async function stat(path: string) {
  try { return await lstat(path); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

// 逐层检查，目录链接、嵌套仓库和文件占用的父目录都不能穿越。
async function leaf(root: string, path: string, create = false) {
  if (!allowed(path, true)) throw new Error("Invalid mirror path");
  if (!(await stat(root))?.isDirectory()) throw new Error("Workspace root unavailable");
  const parts = path.split("/");
  let dir = root;
  for (const part of parts.slice(0, -1)) {
    dir = join(dir, part);
    if (create && !await stat(dir)) await mkdir(dir);
    const info = await stat(dir);
    if (!info) break;
    if (!info.isDirectory() || await stat(join(dir, ".git"))) return;
  }
  return join(root, path);
}

function text(bytes: Buffer) {
  return bytes.length <= maxBytes && isUtf8(bytes) && !bytes.includes(0);
}

export async function inspect(root: string, path: string) {
  const file = await leaf(root, path);
  if (!file) return;
  const info = await stat(file);
  if (!info) return { version: null };
  if (!info.isFile() || info.size > maxBytes || (await realpath(file)).normalize() !== file.normalize()) return;
  const fd = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const bytes = await fd.readFile();
    if (!text(bytes)) return;
    return { version: [info.mode & 0o111 ? "x" : "f", bytes.length, digest(bytes)].join(":"), bytes };
  } finally { await fd.close(); }
}

export type Change = { path: string; before: Version; after: Version };

export async function apply(root: string, { path, before, after }: Change, blobs: Record<string, string>) {
  const current = (await inspect(root, path))?.version;
  if (current === after) return;
  if (current !== before) throw new Error("File changed during sync: " + path);
  const file = await leaf(root, path, after !== null);
  if (!file) throw new Error("Unsafe destination: " + path);
  if (after === null) return unlink(file);
  const [mode, , hash] = after.split(":");
  const bytes = Buffer.from(blobs[hash], "base64");
  if (!text(bytes) || after !== [mode === "x" ? "x" : "f", bytes.length, digest(bytes)].join(":")) {
    throw new Error("Invalid text blob for " + path);
  }
  const tmp = join(dirname(file), ".remote-hand-" + randomUUID());
  try {
    const prior = await stat(file);
    const permissions = (prior?.mode ?? 0o644) & 0o666;
    await writeFile(tmp, bytes, { flag: "wx", mode: mode === "x" ? permissions | ((permissions & 0o444) >> 2) : permissions });
    if ((await inspect(root, path))?.version !== before) throw new Error("File changed during sync: " + path);
    await rename(tmp, file);
  } finally { await rm(tmp, { force: true }); }
}

function git(cwd: string, args: string[], signal: AbortSignal, input?: string[]) {
  return new Promise<string[]>((resolve, reject) => {
    const child = execFile("git", args, { cwd, signal, maxBuffer: 64 << 20, encoding: "utf8" }, (err, out) => {
      if (err && !(input && err.code === 1)) return reject(err);
      resolve(out.split("\0").filter(Boolean));
    });
    if (input) {
      child.stdin!.on("error", reject);
      child.stdin!.end(input.join("\0") + "\0");
    }
  });
}

export async function sourcePaths(root: string, other: string[], signal: AbortSignal) {
  const files = new Set(await git(root, ["ls-files", "-co", "--exclude-standard", "-z"], signal));
  const links = new Set((await git(root, ["ls-files", "-s", "-z"], signal))
    .filter(row => row.startsWith("160000 ")).map(row => row.slice(row.indexOf("\t") + 1)));
  const eligible = (path: string) => !path.split("/").some((_, i, parts) => links.has(parts.slice(0, i + 1).join("/")));
  const missing = [];
  // Git 会拒绝穿过软链的 check-ignore 查询。先确认路径安全且确实不存在。
  for (const path of other) {
    signal.throwIfAborted();
    if (!files.has(path) && eligible(path) && (await inspect(root, path))?.version === null) missing.push(path);
  }
  const ignored = new Set(missing.length ? await git(root, ["check-ignore", "--stdin", "-z"], signal, missing) : []);
  return [...files].filter(eligible).concat(missing.filter(path => !ignored.has(path)));
}

export async function mirrorPaths(root: string, secrets: boolean, signal: AbortSignal, prefix = "") {
  const names: string[] = [];
  for (const entry of await readdir(join(root, prefix), { withFileTypes: true })) {
    signal.throwIfAborted();
    const path = prefix + entry.name;
    if (!allowed(path, secrets)) continue;
    if (entry.isDirectory()) {
      if (!await stat(join(root, path, ".git"))) {
        for (const name of await mirrorPaths(root, secrets, signal, path + "/")) names.push(name);
      }
    } else if (entry.isFile()) names.push(path);
  }
  return names;
}
