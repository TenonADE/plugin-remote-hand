import { realpath } from "node:fs/promises";
import { Jobs } from "./jobs.ts";
import { Mirrors } from "./mirrors.ts";
import { resolveWorkspace, serve, type Packet } from "./peer.ts";
import { listen, send } from "./rpc.ts";
import type { Options } from "./sync.ts";

// 命令可能在轮次结束后继续跑，告诉 daemon 现在停止会打断它。
const jobs = new Jobs(active => send({ jsonrpc: "2.0", method: "keepAlive", params: { active } }));
let mirrors: Mirrors;
await listen(async (call, signal) => {
  const progress = (message: string) => send({ jsonrpc: "2.0", method: "progress", params: { id: call.id, message } });
  switch (call.method) {
    case "initialize":
      mirrors = new Mirrors(await realpath(call.params.dataDir));
      await mirrors.load();
      return null;
    case "shutdown": jobs.close(); return null;
    case "session.bound": return null;
    case "workspace.prepare": return mirrors.prepare(call.params, signal, progress);
    case "workspace.resolve":
      return { cwd: await resolveWorkspace(mirrors.data, call.params.sourcePeerId, call.params.workspaceKey) };
    case "peer.request":
      return { payload: await serve(mirrors.data, call.params.sourcePeerId, call.params.payload as Packet, signal) };
    case "turn.starting":
    case "turn.ending":
      await mirrors.run(call.params.sessionId, call.method === "turn.starting" ? "starting" : "ending", signal, progress);
      return null;
    case "tool.call": {
      const { name, sessionId, arguments: args } = call.params;
      let report;
      switch (name) {
        case "hand_exec": report = await jobs.exec(sessionId, call.params.projectRoot, args, signal); break;
        case "hand_job": report = await jobs.read(sessionId, args, signal); break;
        case "hand_sync": report = await mirrors.run(sessionId, args as Options, signal, () => {}); break;
        default: throw new Error("Unknown tool");
      }
      return { type: "PluginToolResult", text: JSON.stringify(report) };
    }
    case "view.get": return mirrors.view(signal);
    case "action.invoke": {
      const { actionId, itemId, values } = call.params;
      const text = await mirrors.action(actionId, itemId!, values.enabled === true, signal);
      return { type: "PluginActionResult", text };
    }
    default: throw new Error("Unsupported method");
  }
});
jobs.close();
