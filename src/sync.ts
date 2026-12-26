import { allowed, apply, inspect, sourcePaths, type Change, type Version } from "./files.ts";
import { batches, changeCost, collect, pathCost, type Channel } from "./peer.ts";

export type Mirror = {
  key: string; sessionId: string; peerId: string; root: string; secrets: boolean;
  ready: boolean; pending: boolean; base: [string, string][];
};
export type Options = { op: "pull" | "push" | "status"; paths?: string[]; force?: boolean };

export function reconcile(base: string | undefined, source: Version, mirror: Version) {
  if (source === mirror) return "equal";
  // 没有共同版本时，单边新文件只向空的一侧复制。
  if (source === (base ?? null)) return "push";
  if (mirror === (base ?? null)) return "pull";
  return "conflict";
}

export async function sync(state: Mirror, channel: Channel, options: Options, signal: AbortSignal,
  progress: (message: string) => void, save = async () => {}) {
  const { key, secrets, root } = state;
  const { op, paths, force } = options;
  if (force && op !== "pull") throw new Error("Only pull accepts force");
  if (paths?.some(path => !allowed(path, secrets))) throw new Error("Excluded or invalid path");
  const base = new Map(state.base);
  const names = new Set(base.keys());
  let cursor = "";
  let found = false;
  for (;;) {
    const { page, more } = await channel({ key, secrets, op: "list", create: !state.ready, cursor }) as
      { page: string[]; more: boolean };
    for (const name of page) {
      if (!allowed(name, secrets) || name <= cursor) throw new Error("Invalid mirror listing");
      if (base.has(name)) found = true;
      names.add(name);
      cursor = name;
    }
    if (!more) break;
    if (!page.length) throw new Error("Incomplete mirror listing");
  }
  // 同步过的文件在镜像里一个都不剩，多半是目录被清空，不当成删除。清掉基线后，下次拉取会补回镜像。
  // 只同步过一个文件时分不清是清空还是改名，仍按删除处理。
  const emptied = state.ready && base.size > 1 && !found;
  if (emptied) {
    base.clear();
    // 先存下来。补回途中断线或重启后，才会接着补，而不是把没补回的当成删除。
    if (op !== "status") {
      state.base = [];
      await save();
    }
  }
  const include = (path: string) => allowed(path, secrets) &&
    (!paths || paths.some(p => p === path || path.startsWith(p + "/")));
  const files = (await sourcePaths(root, [...names].filter(include), signal)).filter(include);
  const report = { conflicts: [] as string[], push: [] as string[], pull: [] as string[], synced: 0 };
  const changes: Change[] = [];
  const advance = (path: string, value: Version) => value === null ? base.delete(path) : base.set(path, value);
  for (const group of batches(files, pathCost)) {
    const versions = await channel({ key, secrets, op: "inspect", paths: group });
    if (!Array.isArray(versions) || versions.length !== group.length) throw new Error("Incomplete mirror scan");
    for (const [index, path] of group.entries()) {
      signal.throwIfAborted();
      const b = versions[index];
      if (b === false) continue;
      if (b !== null && (typeof b !== "string" || !/^[fx]:\d{1,6}:[a-f0-9]{64}$/.test(b))) throw new Error("Invalid mirror version");
      const a = (await inspect(root, path))?.version;
      if (a === undefined) continue;
      const direction = reconcile(base.get(path), a, b);
      if (direction === "equal") advance(path, a);
      else if (direction === op || (direction === "conflict" && force)) {
        changes.push(op === "pull" ? { path, before: b, after: a } : { path, before: a, after: b });
      } else report[direction === "conflict" ? "conflicts" : direction].push(path);
    }
  }
  for (const group of batches(changes, changeCost)) {
    signal.throwIfAborted();
    if (op === "pull") {
      const blobs = await collect(root, group, signal);
      const response = await channel({ key, secrets, op: "write", changes: group, blobs });
      if (response !== null) throw new Error("Mirror batch was not acknowledged");
    } else {
      const blobs = await channel({ key, secrets, op: "read", changes: group }) as Record<string, string>;
      for (const change of group) {
        signal.throwIfAborted();
        await apply(root, change, blobs);
      }
    }
    for (const change of group) advance(change.path, change.after);
    report.synced += group.length;
    progress(op + " " + report.synced + "/" + changes.length);
  }
  if (op !== "status") state.base = [...base];
  const conflicts = report.conflicts;
  if (emptied) progress("Mirror had lost all synced files. Project files were kept" + (op === "pull" ? " and copied back" : "; the next pull copies them back"));
  else progress(conflicts.length ? ("Conflicts left unchanged (" + conflicts.length + "): " + conflicts.join(", ")).slice(0, 1500)
    : op + " complete: " + report.synced + " files");
  return report;
}
