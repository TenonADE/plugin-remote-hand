// 在同级 daemon 执行 pnpm build:bundled 后运行，使用随包的内置插件。只有模型驱动是测试替身。
import { test } from "node:test";
import assert from "node:assert/strict";
import { promisify } from "node:util";
import { execFile, execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { encodePairingLink, parsePairingLink } from "@tenonade/protocol/connection";
import { Client } from "../../../daemon/dist/api/client.js";
import { startDaemon } from "../../../daemon/dist/api/server.js";
import { call as callTool } from "../../../daemon/dist/mcp/server.js";
import { paths, setLan, writePrivateJson } from "../../../daemon/dist/paths.js";

const pluginId = "remote-hand";
const read = (root, name) => readFileSync(join(root, name), "utf8");
const write = (root, name, text) => writeFileSync(join(root, name), text);

async function until(probe) {
  for (let i = 0; i < 300; i++) {
    const result = await probe();
    if (result) return result;
    await delay(25);
  }
  throw new Error("Timeout: " + probe);
}

test("two daemons, remote Run and MCP callbacks", { timeout: 60000 }, async t => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "r1-")));
  const root = join(base, "project");
  const other = join(base, "other");
  const homeA = join(base, "a");
  const homeB = join(base, "b");
  const clients = [], servers = [];
  t.after(async () => {
    for (const client of clients) client.close();
    for (const server of servers) await server.close();
    rmSync(base, { recursive: true });
    console.log("Cleanup exit=0", base);
  });
  for (const dir of [root, other, homeA, homeB]) mkdirSync(dir);
  for (const cwd of [root, other]) execFileSync("git", ["init", "-q"], { cwd });
  write(other, "doc", "other");
  write(root, "doc", "v1");
  write(root, ".env", "private");
  write(root, "large", "z".repeat(384 * 1024));
  writePrivateJson(paths(homeA).config, { projects: [{ id: "work", path: root }, { id: "other", path: other }] });
  setLan(paths(homeB).config, true);

  const turns = [], resumed = [];
  let mirror, remote, runtimeId, receipt, child, failure;
  const waiting = Promise.withResolvers();
  function open(input, nativeSessionId = randomUUID()) {
    const cwd = input.project.path;
    const paused = Promise.withResolvers();
    if (cwd !== root && !mirror) mirror = cwd;
    return {
      nativeSessionId,
      async cancelTurn() { paused.resolve(); },
      async close() { paused.resolve(); },
      async *sendTurn({ text }) {
        turns.push(text);
        const step = text.replace(/\n<\/tenon-event>$/, "").split("\n").at(-1);
        const call = async (name, args) => {
          const runId = input.mcpServers.tenon.args.at(-1);
          const mcp = await Client.connect(paths(homeB).socket, { sessionId: "remote-run", runId });
          try {
            const result = await mcp.request({ type: "CallPluginTool", name: "call:" + name, arguments: args });
            const reply = JSON.parse(result.text);
            assert.ok(!reply.isError, reply.text);
            const value = JSON.parse(reply.text);
            return value.type === "PluginToolResult" ? JSON.parse(value.text) : value;
          } finally { mcp.close(); }
        };
        try {
          if (text.includes('<tenon-event kind="receipt">')) {
            receipt = read(root, "child");
          } else if (step === "first") {
            assert.match(text, /text mirror/);
            assert.equal(read(cwd, "doc"), "v1");
            write(cwd, "doc", "v2");
            const run = await call("hand_exec", { command: "git rev-parse --show-toplevel; cat doc" });
            assert.equal(run.output, root + "\nv1");
            assert.equal(run.exit, 0);
            console.log("PASS hand_exec on A without implicit push", run.output);
            const bg = await call("hand_exec", { command: "printf job-ok", wait: 0 });
            assert.equal((await call("hand_job", { jobId: bg.jobId, op: "wait" })).output, "job-ok");
          } else if (step === "second") {
            assert.equal(text, "second");
            assert.equal(read(cwd, "doc"), "v3");
            write(cwd, "doc", "v4");
          } else if (step === "conflict") {
            write(cwd, "doc", "B");
            write(root, "doc", "A");
            write(cwd, "other", "ok");
            assert.deepEqual((await call("hand_sync", { op: "status" })).conflicts, ["doc"]);
          } else if (step === "fail") {
            await call("hand_sync", { op: "pull", force: true, paths: ["doc"] });
            assert.equal(read(cwd, "doc"), "A");
            write(cwd, "retry", "saved");
            renameSync(join(root, ".git"), join(base, "disabled"));
          } else if (step === "recover") {
            assert.equal(read(root, "retry"), "saved");
          } else if (step === "disconnect") {
            waiting.resolve();
            await paused.promise;
            return;
          } else if (step === "delegate") {
            child = await call("delegate", { delegationId: "child", targetRuntimeId: runtimeId, targetPeerId: remote.peerId,
              workspaceProvider: pluginId, task: "child", canDelegate: false });
          } else if (step === "child") {
            assert.notEqual(cwd, mirror);
            write(cwd, "child", "delivered");
          } else if (step === "elsewhere") {
            assert.equal(read(cwd, "doc"), "other");
            write(cwd, "made", "by B");
            assert.equal((await call("hand_exec", { command: "git rev-parse --show-toplevel" })).output, other + "\n");
          }
        } catch (error) { failure = error; throw error; }
        yield { type: "ItemAdded", item: { type: "agentMessage", id: randomUUID(), text: "ok", status: "completed" } };
        yield { type: "TurnEnded", status: "completed", finalText: "ok" };
      },
    };
  }
  const driver = {
    harness: "fake", accountId: "test",
    capabilities: {
      resume: true, steer: false, sessionMcp: true, disableBuiltinTools: false, nativeRemoteExec: false,
      permissionRequest: true, subSessions: false, usageReport: false, reasoning: false, plan: false,
      planMode: false, subagents: false, fork: false, contextCompaction: false, imageInput: false, permissionModes: ["auto"],
    },
    async startSession(input) { return open(input); },
    async resumeSession(input, id) { resumed.push(id); return open(input, id); },
  };
  for (const home of [homeA, homeB]) {
    servers.push(await startDaemon({ home, builtins: resolve("../../daemon/dist/builtins"), drivers: [driver], lanBind: { host: "127.0.0.1", port: 0 } }));
    const client = await Client.connect(paths(home).socket);
    clients.push(client);
    const plugin = await client.request({ type: "SetPluginEnabled", pluginId, enabled: true });
    assert.deepEqual([plugin.builtin, plugin.peer, plugin.status], [true, true, "running"]);
  }
  const [a, b] = clients;
  const { link } = await b.request({ type: "CreatePairingOffer" });
  const invitation = encodePairingLink({ ...parsePairingLink(link), addresses: ["127.0.0.1:" + servers[1].peers.lan.config.port] });
  const { peerId } = await a.request({ type: "PairPeer", link: invitation });
  const source = await a.request({ type: "GetPeerIdentity" });
  await b.request({ type: "SetPeerGrant", peerId: source.peerId, enabled: true, access: "full" });
  async function connect(enabled) {
    await a.request({ type: "SetPeerEnabled", peerId, enabled });
    if (enabled) await until(() => servers[0].peers.status(peerId)?.state === "online");
  }
  await connect(true);
  remote = { peerId, workspaceProvider: pluginId };
  runtimeId = (await b.request({ type: "ListRuntimes" })).runtimes[0].id;
  const create = { type: "CreateSession", projectId: "work", runtimeId, config: { permissionMode: "auto" } };
  const localRuntimeId = (await a.request({ type: "ListRuntimes" })).runtimes[0].id;
  const { id: local } = await a.request({ ...create, runtimeId: localRuntimeId });
  const plugins = [{ pluginId }];
  await assert.rejects(a.request({ ...create, runtimeId: localRuntimeId, plugins }), error => error.detail.code === "InvalidPlugin");
  await assert.rejects(a.request({ type: "SetSessionPlugins", sessionId: local, plugins }), error => error.detail.code === "InvalidPlugin");
  const injections = async sessionId => (await a.request({ type: "GetSessionInjections", sessionId })).items
    .filter(i => i.source === "plugin:" + pluginId);
  assert.deepEqual(await injections(local), []);
  const { id: sessionId } = await a.request({ ...create, remote });
  assert.equal((await injections(sessionId)).length, 4);
  assert.ok(mirror.startsWith(join(homeB, "plugin-data", pluginId) + "/"));
  assert.equal(read(mirror, "large"), read(root, "large"));
  assert.ok(!existsSync(join(mirror, ".env")));
  console.log("PASS mirror, isolation, injection", sessionId, mirror);
  const snapshot = () => a.request({ type: "GetSnapshot", sessionId });
  const send = text => a.request({ type: "SendTurn", sessionId, text });
  async function done(turn, expected = "completed") {
    const result = await until(async () => {
      if (failure) throw failure;
      const current = (await snapshot()).entities.find(e => e.type === "Turn" && e.id === turn.id);
      return current?.status !== "running" && current;
    });
    assert.equal(result.status, expected, JSON.stringify(result));
    return result;
  }
  await done(await send("first"));
  assert.equal(read(root, "doc"), "v2");
  write(root, "doc", "v3");
  await done(await send("second"));
  assert.equal(read(root, "doc"), "v4");
  console.log("PASS two turns v1 -> v2 -> v3 -> v4");
  await done(await send("conflict"));
  assert.equal(read(root, "doc"), "A");
  assert.equal(read(mirror, "doc"), "B");
  assert.equal(read(root, "other"), "ok");
  const conflict = (await snapshot()).items.find(i => i.type === "pluginActivity" && i.message?.includes("Conflicts"));
  assert.match(conflict.message, /doc/);
  console.log("PASS", conflict.message);
  const failed = await done(await send("fail"), "failed");
  assert.match(failed.reason, /Model finished.*writeback.*Do not rerun/);
  assert.ok(!existsSync(join(root, "retry")));
  renameSync(join(base, "disabled"), join(root, ".git"));
  await done(await send("recover"));
  console.log("PASS retry before model", failed.reason.split("\n")[0]);
  const interrupted = await send("disconnect");
  await waiting.promise;
  const before = resumed.length;
  const native = (await snapshot()).entities.filter(e => e.type === "Run").at(-1).nativeSessionId;
  await connect(false);
  await done(interrupted, "failed");
  await connect(true);
  await done(await send("resume"));
  assert.deepEqual(resumed.slice(before), [native]);
  assert.equal(turns.filter(text => text === "disconnect").length, 1);
  console.log("PASS disconnect and resume without replay");
  await done(await send("delegate"));
  await until(() => { if (failure) throw failure; return receipt; });
  assert.equal(receipt, "delivered");
  assert.equal(child.depth, 1);
  console.log("PASS delegate via remote MCP, receipt after writeback", child.childSessionId);
  await a.request({ type: "SetPluginEnabled", pluginId: "super-agent", enabled: true });
  const lead = await a.request({ type: "CreateSession", config: create.config, runtimeId: localRuntimeId,
    plugins: [{ pluginId: "super-agent", projectIds: ["work", "other"] }] });
  assert.deepEqual(lead.plugins.map(p => p.pluginId), ["super-agent", "memory"]);
  const mcp = await Client.connect(paths(homeA).socket, { sessionId: lead.id });
  clients.push(mcp);
  const invoke = (name, args) => callTool(mcp, lead.id, name, args);
  const found = await invoke("list_runtimes", { includeRemote: true });
  assert.deepEqual(found.peers.map(p => [p.peerId, p.state]), [[peerId, "online"]]);
  assert.deepEqual(found.mirrors.map(r => [r.runtime.id, r.workspaceProviders]), [[runtimeId, [pluginId]]]);
  const edge = await invoke("delegate", { delegationId: "elsewhere", targetRuntimeId: runtimeId, targetPeerId: peerId,
    workspaceProvider: pluginId, projectId: "other", task: "elsewhere", canDelegate: false });
  assert.equal(edge.projectId, "other");
  await invoke("task", { op: "upsert", title: "Elsewhere", delegationIds: ["elsewhere"] });
  const finished = await until(async () => {
    if (failure) throw failure;
    const state = JSON.parse((await invoke("task", { op: "list" })).text);
    const [delegation] = state.tasks[0].delegations;
    return delegation.result && delegation;
  });
  assert.deepEqual([finished.delegationId, finished.state], ["elsewhere", "completed"]);
  assert.equal(read(other, "made"), "by B");
  assert.ok(!existsSync(join(root, "made")));
  const owned = await a.request({ type: "ListSessions", projectId: "other" });
  assert.deepEqual(owned.sessions.map(s => [s.id, s.workspace.path]), [[edge.childSessionId, other]]);
  const mirrors = (await a.request({ type: "GetPluginView", pluginId, viewId: "mirrors" })).content.items;
  assert.ok(mirrors.find(i => i.title.startsWith(edge.childSessionId)).detail.startsWith(other + "\n"));
  console.log("PASS Super Agent mirrors a managed non-primary project", edge.childSessionId);
  const view = async () => (await a.request({ type: "GetPluginView", pluginId, viewId: "mirrors" })).content.items.find(i => i.title.startsWith(sessionId));
  const itemId = (await view()).id;
  const cli = async (...args) => {
    const { stdout } = await promisify(execFile)(process.execPath, [resolve("../../daemon/dist/cli.js"), ...args],
      { env: { ...process.env, TENON_HOME: homeA }, timeout: 10000 });
    return JSON.parse(stdout);
  };
  const target = ["--runtime", runtimeId, "--peer", peerId, "--workspace-provider", pluginId];
  const another = await cli("session", "create", "--project", "work", "--permission-mode", "auto", ...target);
  assert.deepEqual(another.remote, remote);
  const remove = () => a.request({ type: "InvokePluginAction", pluginId, actionId: "remove", viewId: "mirrors", itemId, values: {} });
  await assert.rejects(remove(), /still in use/);
  const next = await a.request({ type: "Handoff", sessionId, toRuntimeId: localRuntimeId });
  assert.notEqual(next.id, sessionId);
  assert.equal(next.remote, undefined);
  assert.match((await view()).title, /Active/);
  await assert.rejects(remove(), /still in use/);
  const back = await cli("handoff", next.id, ...target);
  assert.deepEqual(back.remote, remote);
  console.log("PASS explicit binding rejected, CLI create and handoff to new sessions");
  const archive = archived => a.request({ type: "UpdateSession", sessionId, archived });
  await archive(true);
  assert.match((await view()).title, /Can clean up/);
  write(mirror, "pending", "preserved");
  await archive(false);
  assert.match((await view()).title, /Active/);
  assert.equal(read(mirror, "pending"), "preserved");
  await archive(true);
  await remove();
  assert.ok(!existsSync(mirror));
  assert.equal(await view(), undefined);
  assert.equal(read(root, "doc"), "A");
  console.log("PASS manual cleanup via A after archiving");
});
