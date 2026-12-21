import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decodePluginRpc } from "@tenonade/protocol/plugin-rpc";

test("cancelling prepare cancels its in-flight peer request", { timeout: 5000 }, async t => {
  const dataDir = await mkdtemp(join(tmpdir(), "rh-"));
  const child = spawn(process.execPath, ["src/main.ts"], { stdio: ["pipe", "pipe", "inherit"] });
  t.after(async () => {
    child.kill();
    await rm(dataDir, { recursive: true, force: true });
  });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const next = async () => decodePluginRpc(JSON.parse((await lines.next()).value!));
  const send = (request: object) => child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...request }) + "\n");
  send({ id: 1, method: "initialize", params: { api: 1, dataDir } });
  assert.deepEqual(await next(), { jsonrpc: "2.0", id: 1, result: null });
  send({ id: 2, method: "workspace.prepare", params: {
    sessionId: "mirror", peerId: "NOQtSvXvlKB6OoQgG4idTNGnQ8snsRtqEEOKj-uOWEc", projectRoot: dataDir, resume: false,
  } });
  assert.partialDeepStrictEqual(await next(), { method: "progress", params: { id: 2 } });
  assert.partialDeepStrictEqual(await next(), { method: "view.changed" });
  const call = await next();
  assert.ok("method" in call && call.method === "host.peerRequest");
  send({ method: "$/cancelRequest", params: { id: 2 } });
  assert.partialDeepStrictEqual(await next(), { method: "$/cancelRequest", params: { id: call.id } });
  assert.partialDeepStrictEqual(await next(), { id: 2, error: { code: -32800 } });
});
