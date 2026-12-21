import { mkdir, realpath, rm } from "node:fs/promises";
import { join } from "node:path";
import type { JsonValue } from "@tenonade/protocol/plugin-rpc";
import { allowed, apply, digest, inspect, mirrorPaths, stat, type Change, type Version } from "./files.ts";

type Request =
  | { op: "list"; create: boolean; cursor: string }
  | { op: "inspect"; paths: string[] }
  | { op: "read"; changes: Change[] }
  | { op: "write"; changes: Change[]; blobs: Record<string, string> }
  | { op: "remove" };
export type Packet = Request & { key: string; secrets: boolean };
export type Channel = (packet: Packet) => Promise<JsonValue>;

// 预留 RPC、连接层信封和加密编码空间。
const budget = 580 * 1024;
export function* batches<T>(items: T[], cost: (item: T) => number) {
  let size = 0;
  let batch: T[] = [];
  for (const item of items) {
    const bytes = cost(item);
    if (bytes > budget) throw new Error("Mirror entry exceeds frame budget");
    if (size + bytes > budget) {
      yield batch;
      size = 0;
      batch = [];
    }
    batch.push(item);
    size += bytes;
  }
  if (batch.length) yield batch;
}

export const pathCost = (path: string) => 120 + Buffer.byteLength(JSON.stringify(path));
export const changeCost = (change: Change) => 120 + Buffer.byteLength(JSON.stringify(change)) +
  (change.after ? 4 * Math.ceil(Number(change.after.split(":")[1]) / 3) : 0);

export async function collect(root: string, changes: Change[], signal: AbortSignal) {
  const blobs: Record<string, string> = {};
  for (const { path, after } of changes) {
    signal.throwIfAborted();
    const file = await inspect(root, path);
    if (!file || file.version !== after) throw new Error("Changed during transfer: " + path);
    if (file.bytes) blobs[after!.split(":")[2]] = file.bytes.toString("base64");
  }
  return blobs;
}

function folder(data: string, source: string, key: string) {
  if (!/^[a-f0-9]{64}$/.test(key)) throw new Error("Invalid mirror key");
  return join(data, "mirror-" + digest(JSON.stringify([source, key])));
}

export async function resolveWorkspace(data: string, source: string, key: string) {
  const root = folder(data, source, key);
  if (!(await stat(root))?.isDirectory() || await realpath(root) !== root) throw new Error("Mirror unavailable");
  return root;
}

export async function serve(data: string, source: string, packet: Packet, signal: AbortSignal): Promise<JsonValue> {
  const { op, key, secrets } = packet;
  const dir = folder(data, source, key);
  if (op === "remove") {
    await rm(dir, { recursive: true, force: true });
    return null;
  }
  if (op === "list" && packet.create && !await stat(dir)) await mkdir(dir, { mode: 0o700 });
  const root = await resolveWorkspace(data, source, key);
  if (op === "list") {
    const names = (await mirrorPaths(root, secrets, signal)).filter(p => p > packet.cursor).sort();
    const page = batches(names, pathCost).next().value ?? [];
    return { page, more: page.length < names.length };
  }
  const paths = op === "inspect" ? packet.paths : packet.changes.map(c => c.path);
  if (paths.some(path => !allowed(path, secrets))) throw new Error("Unsafe mirror path");
  switch (op) {
    case "inspect": {
      const result: (Version | false)[] = [];
      for (const path of paths) {
        signal.throwIfAborted();
        const file = await inspect(root, path);
        result.push(file ? file.version : false);
      }
      return result;
    }
    case "read": return collect(root, packet.changes, signal);
    case "write":
      for (const change of packet.changes) {
        signal.throwIfAborted();
        await apply(root, change, packet.blobs);
      }
      return null;
    default: throw new Error("Unknown mirror operation");
  }
}
