import { randomUUID } from "node:crypto";
import { readdir, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { PluginViewItem } from "@tenonade/protocol";
import type { PeerRequestResult, PluginRpcRequest, Snapshot, ViewGetResult } from "@tenonade/protocol/plugin-rpc";
import { digest } from "./files.ts";
import { request, send } from "./rpc.ts";
import type { Channel } from "./peer.ts";
import { sync, type Mirror, type Options } from "./sync.ts";

type Prepare = Extract<PluginRpcRequest, { method: "workspace.prepare" }>["params"];
type Progress = (message: string) => void;
const changed = () => send({ jsonrpc: "2.0", method: "view.changed", params: {} });

function channel(peerId: string, signal: AbortSignal): Channel {
  return async payload => {
    const result = await request({ jsonrpc: "2.0", id: randomUUID(), method: "host.peerRequest",
      params: { peerId, payload } }, signal) as PeerRequestResult;
    return result.payload;
  };
}

async function currentPeer(sessionId: string, signal: AbortSignal) {
  try {
    const result = await request({ jsonrpc: "2.0", id: randomUUID(), method: "host.request",
      params: { command: { type: "GetSnapshot", sessionId } } }, signal) as Snapshot;
    const session = result.entities.find(e => e.type === "Session" && e.id === sessionId);
    if (session?.type !== "Session") throw new Error("Snapshot missing session");
    // 交接后原对话仍留在镜像里，归档后才算不再使用。
    return !session.archived && session.remote?.workspaceProvider === "remote-hand" ? session.remote.peerId : undefined;
  } catch (error) {
    // 宿主把 CommandError 统一映射到 -32001，只保留 message。
    if (["Session outside plugin scope", "Unknown session: " + sessionId, "PermissionDenied", "NotFound"]
      .includes((error as Error).message)) return;
    throw error;
  }
}

export class Mirrors {
  data: string;
  records = new Map<string, Mirror>();
  queues = new Map<string, Promise<void>>();

  constructor(data: string) { this.data = data; }

  async load() {
    for (const name of await readdir(this.data)) {
      if (!/^state-[a-f0-9]{64}\.json$/.test(name)) continue;
      const record: Mirror = JSON.parse(await readFile(join(this.data, name), "utf8"));
      this.records.set(record.key, record);
    }
  }

  async save(state: Mirror) {
    const file = join(this.data, "state-" + state.key + ".json");
    const tmp = file + "." + randomUUID();
    await writeFile(tmp, JSON.stringify(state), { mode: 0o600, flag: "wx" });
    await rename(tmp, file);
    this.records.set(state.key, state);
  }

  async serial<T>(root: string, signal: AbortSignal, run: () => Promise<T>) {
    const previous = this.queues.get(root);
    const next = Promise.withResolvers<void>();
    this.queues.set(root, next.promise);
    try {
      await previous;
      signal.throwIfAborted();
      return await run();
    } finally {
      next.resolve();
      if (this.queues.get(root) === next.promise) this.queues.delete(root);
    }
  }

  async prepare({ sessionId, projectRoot, peerId, resume }: Prepare, signal: AbortSignal, progress: Progress) {
    const root = await realpath(projectRoot);
    const key = digest(JSON.stringify([sessionId, peerId]));
    progress(resume ? "Checking mirror for resume" : "Preparing text mirror");
    return this.serial(root, signal, async () => {
      let state = this.records.get(key);
      if (!state) {
        state = { root, key, sessionId, peerId, ready: false, pending: false, secrets: false, base: [] };
        await this.save(state);
        changed();
      }
      if (root !== state.root) throw new Error("Project root changed");
      await sync(state, channel(peerId, signal), { op: state.pending ? "status" : "pull" }, signal, progress, () => this.save(state));
      state.ready = true;
      await this.save(state);
      return { workspaceKey: key };
    });
  }

  async run(sessionId: string, mode: "starting" | "ending" | Options, signal: AbortSignal, progress: Progress) {
    const candidates = [...this.records.values()].filter(s => s.sessionId === sessionId);
    const peer = candidates.length > 1 ? await currentPeer(sessionId, signal) : candidates[0]?.peerId;
    const state = candidates.find(s => s.peerId === peer);
    if (!state?.ready) throw new Error("No prepared mirror");
    return this.serial(state.root, signal, async () => {
      const transfer = (options: Options) => sync(state, channel(state.peerId, signal), options, signal, progress, () => this.save(state));
      if (mode === "starting" && state.pending) {
        progress("Retrying incomplete writeback");
        await transfer({ op: "push" });
        state.pending = false;
        await this.save(state);
      }
      if (mode === "ending") {
        state.pending = true;
        await this.save(state);
      }
      const report = await transfer(typeof mode === "object" ? mode : { op: mode === "starting" ? "pull" : "push" });
      if (mode === "ending") state.pending = false;
      if (typeof mode === "string" || mode.op !== "status") await this.save(state);
      return report;
    });
  }

  async view(signal: AbortSignal): Promise<ViewGetResult> {
    const items: PluginViewItem[] = [];
    for (const { key, sessionId, peerId, root, pending, secrets } of this.records.values()) {
      let status: string;
      try { status = await currentPeer(sessionId, signal) === peerId ? "Active" : "Can clean up"; }
      catch (error) { signal.throwIfAborted(); status = "Unknown: " + (error as Error).message; }
      items.push({ id: key, title: sessionId + " · " + status,
        detail: [root, "Peer " + peerId, "Key " + key, pending && "Writeback pending", secrets && "Sharing secrets"].filter(Boolean).join("\n"),
        link: { type: "session", sessionId }, actions: ["secrets", "remove"] });
    }
    return { content: { type: "list", items, empty: { zh: "还没有镜像", en: "No mirrors yet" } } };
  }

  async action(action: string, key: string, enabled: boolean, signal: AbortSignal) {
    const state = this.records.get(key);
    if (!state) throw new Error("Unknown mirror key");
    return this.serial(state.root, signal, async () => {
      if (!this.records.has(key)) throw new Error("Mirror already removed");
      if (action === "remove") {
        if (await currentPeer(state.sessionId, signal) === state.peerId) throw new Error("Mirror still in use");
        await channel(state.peerId, signal)({ key, secrets: false, op: "remove" });
        await rm(join(this.data, "state-" + key + ".json"));
        this.records.delete(key);
      } else if (action === "secrets") {
        state.secrets = enabled;
        await this.save(state);
      } else throw new Error("Unknown action");
      changed();
      return action === "remove" ? "Mirror removed" : "Secret sharing " + (enabled ? "enabled" : "disabled");
    });
  }
}
