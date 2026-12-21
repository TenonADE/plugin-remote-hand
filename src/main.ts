import { realpath } from "node:fs/promises";
import { Mirrors } from "./mirrors.ts";
import { resolveWorkspace, serve, type Packet } from "./peer.ts";
import { listen, send } from "./rpc.ts";
import type { Options } from "./sync.ts";

import { Jobs } from "./jobs.ts";

const jobs = new Jobs();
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
      const { actionId, values } = call.params;
      const text = await mirrors.action(actionId, String(values.key), values.enabled === true, signal);
      return { type: "PluginActionResult", text };
    }
    default: throw new Error("Unsupported method");
  }
});
jobs.close();
