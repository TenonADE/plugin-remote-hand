import assert from "node:assert/strict";
import { test } from "node:test";
import { execFileSync } from "node:child_process";
import { mkdtemp, realpath, rm, writeFile, readFile, symlink } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { digest, maxBytes } from "../src/files.ts";
import { resolveWorkspace, serve, type Channel } from "../src/peer.ts";
import { sync, type Mirror, type Options } from "../src/sync.ts";

test("peer batches, conflicts, deletion, skipped files and forced pull", async t => {
  const tmp = async () => {
    const dir = await realpath(await mkdtemp(join(tmpdir(), "rh-")));
    t.after(() => rm(dir, { recursive: true, force: true }));
    return dir;
  };
  const root = await tmp();
  const data = await tmp();
  execFileSync("git", ["init", "-q"], { cwd: root });
  const key = digest("test");
  const state: Mirror = { root, key, sessionId: "s", peerId: "b", secrets: false, ready: false, base: [], pending: false };
  let writes = 0;
  const channel: Channel = async packet => {
    assert.ok(Buffer.byteLength(JSON.stringify(packet)) < 700_000);
    const response = await serve(data, "a", packet, t.signal);
    if (packet.op === "write") {
      writes++;
      await serve(data, "a", packet, t.signal);
    }
    assert.ok(Buffer.byteLength(JSON.stringify(response)) < 700_000);
    return response;
  };
  const run = (opts: Options) => sync(state, channel, opts, t.signal, () => {});
  const put = (dir: string, path: string, content: string) => writeFile(join(dir, path), content);
  const read = (dir: string, path: string) => readFile(join(dir, path), "utf8");
  for (const path of ["a", "b", ".env", ".mcp.json", "delete", "kept"]) await put(root, path, path);
  for (const path of ["big1", "big2"]) await put(root, path, "a".repeat(maxBytes));
  await run({ op: "pull" });
  state.ready = true;
  const mirror = await resolveWorkspace(data, "a", key);
  await assert.rejects(resolveWorkspace(data, "other", key));
  assert.ok(writes >= 2);
  for (const path of [".env", ".mcp.json"]) await assert.rejects(read(mirror, path));
  await put(root, "a", "left");
  await put(mirror, "a", "right");
  await put(mirror, "b", "changed");
  await rm(join(mirror, "delete"));
  await put(mirror, "kept", "\0");
  await put(mirror, "new", "new");
  const report = await run({ op: "push" });
  assert.deepEqual(report.conflicts, ["a"]);
  assert.equal(await read(root, "a"), "left");
  assert.equal(await read(mirror, "a"), "right");
  assert.equal(await read(root, "new"), "new");
  assert.equal(await read(root, "b"), "changed");
  assert.equal(await read(root, "kept"), "kept");
  await assert.rejects(read(root, "delete"));
  await put(mirror, "b", "pending");
  await run({ op: "pull", paths: ["a"], force: true });
  assert.equal(await read(mirror, "a"), "left");
  assert.equal(await read(mirror, "b"), "pending");
  state.secrets = true;
  await run({ op: "pull" });
  assert.equal(await read(mirror, ".env"), ".env");
  assert.deepEqual((await run({ op: "status" })).push, ["b"]);
  await rm(mirror, { recursive: true });
  await assert.rejects(run({ op: "push" }), /unavailable/);
  await symlink(root, mirror);
  await assert.rejects(run({ op: "push" }), /unavailable/);
});

test("an emptied mirror never deletes project files and is refilled by the next pull", async t => {
  const tmp = async () => {
    const dir = await realpath(await mkdtemp(join(tmpdir(), "rh-")));
    t.after(() => rm(dir, { recursive: true, force: true }));
    return dir;
  };
  const root = await tmp();
  const data = await tmp();
  execFileSync("git", ["init", "-q"], { cwd: root });
  const key = digest("emptied");
  const state: Mirror = { root, key, sessionId: "s", peerId: "b", secrets: false, ready: false, base: [], pending: false };
  const messages: string[] = [];
  let saved = structuredClone(state);
  const run = (op: Options["op"]) => sync(state, packet => serve(data, "a", packet, t.signal), { op }, t.signal, m => messages.push(m));
  const files = ["one", "two", "three"];
  for (const path of files) await writeFile(join(root, path), path);
  await run("pull");
  state.ready = true;
  const mirror = await resolveWorkspace(data, "a", key);
  for (const path of files) await rm(join(mirror, path));
  await writeFile(join(mirror, "new"), "new");
  await run("push");
  assert.match(messages.at(-1)!, /Project files were kept/);
  for (const path of [...files, "new"]) assert.equal(await readFile(join(root, path), "utf8"), path);
  // 写回中断后会重试，再推一次也不能删。
  await run("push");
  for (const path of files) assert.equal(await readFile(join(root, path), "utf8"), path);
  await run("pull");
  for (const path of files) assert.equal(await readFile(join(mirror, path), "utf8"), path);
  // 补回途中断线，重试要接着补，不能把没补回的当成删除。
  for (const path of [...files, "new"]) await rm(join(mirror, path));
  await assert.rejects(sync(state, async packet => {
    if (packet.op !== "write") return serve(data, "a", packet, t.signal);
    await writeFile(join(mirror, "one"), "one");
    throw new Error("offline");
  }, { op: "pull" }, t.signal, () => {}, async () => { saved = structuredClone(state); }), /offline/);
  Object.assign(state, saved);
  await run("pull");
  await run("push");
  for (const path of files) {
    assert.equal(await readFile(join(root, path), "utf8"), path);
    assert.equal(await readFile(join(mirror, path), "utf8"), path);
  }
  // 补回之后，正常删除照常写回。
  await rm(join(mirror, "one"));
  await run("push");
  await assert.rejects(readFile(join(root, "one")));
  assert.equal(await readFile(join(root, "two"), "utf8"), "two");
});
