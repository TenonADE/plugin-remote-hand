import { createInterface } from "node:readline";
import { decodePluginRpc } from "@tenonade/protocol/plugin-rpc";

for await (const line of createInterface({ input: process.stdin })) {
  const message = decodePluginRpc(JSON.parse(line));
  if ("method" in message && "id" in message) {
    const reply = ["initialize", "shutdown", "session.bound"].includes(message.method)
      ? { result: null } : { error: { code: -32601, message: "Unsupported method" } };
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, ...reply }) + "\n");
  }
}
