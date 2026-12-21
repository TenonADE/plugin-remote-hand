import { createInterface } from "node:readline";
import {
  checkPluginRpcResult, decodePluginRpc, type HostPeerRequest, type HostRequest,
  type PluginRpcId, type PluginRpcMessage, type PluginRpcRequest, type PluginRpcResult,
} from "@tenonade/protocol/plugin-rpc";

type Call = HostPeerRequest | HostRequest;
type Handle = (request: PluginRpcRequest, signal: AbortSignal) => Promise<PluginRpcResult>;
const pending = new Map<PluginRpcId, (message: Exclude<PluginRpcMessage, { method: string }>) => void>();

export function send(message: PluginRpcMessage) {
  const line = JSON.stringify(message);
  if (Buffer.byteLength(line) >= 1024 * 1024) throw new Error("Plugin frame too large");
  process.stdout.write(line + "\n");
}

export async function request(call: Call, signal: AbortSignal) {
  signal.throwIfAborted();
  const { id } = call;
  const reply = Promise.withResolvers<PluginRpcResult>();
  const cancel = () => {
    send({ jsonrpc: "2.0", method: "$/cancelRequest", params: { id } });
    reply.reject(signal.reason);
  };
  pending.set(id, message => {
    if ("error" in message) reply.reject(new Error(message.error.message));
    else reply.resolve(message.result);
  });
  signal.addEventListener("abort", cancel, { once: true });
  try {
    send(call);
    const result = await reply.promise;
    checkPluginRpcResult(call, result);
    return result;
  } finally {
    pending.delete(id);
    signal.removeEventListener("abort", cancel);
  }
}

export async function listen(handle: Handle) {
  const active = new Map<PluginRpcId, AbortController>();
  async function answer(call: PluginRpcRequest) {
    const controller = new AbortController();
    const { id } = call;
    active.set(id, controller);
    try {
      const result = await handle(call, controller.signal);
      controller.signal.throwIfAborted();
      send({ jsonrpc: "2.0", id, result });
    } catch (error) {
      const cancelled = controller.signal.aborted;
      const message = cancelled ? "Cancelled" : (error as Error).message.slice(0, 2000) || "Plugin request failed";
      send({ jsonrpc: "2.0", id, error: { code: cancelled ? -32800 : -32000, message } });
    } finally { active.delete(id); }
  }
  for await (const line of createInterface({ input: process.stdin })) {
    const message = decodePluginRpc(JSON.parse(line));
    if (!("method" in message)) {
      if (message.id !== null) pending.get(message.id)?.(message);
    } else if (message.method === "$/cancelRequest") active.get(message.params.id)?.abort();
    else if ("id" in message) void answer(message);
  }
  for (const controller of active.values()) controller.abort();
}
