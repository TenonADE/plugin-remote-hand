import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Jobs } from "../src/jobs.ts";

test("commands run in project, job output and cancellation stay in session", async t => {
  const root = await mkdtemp(join(tmpdir(), "rh-"));
  const active: boolean[] = [];
  const jobs = new Jobs(value => active.push(value));
  t.after(() => { jobs.close(); return rm(root, { recursive: true, force: true }); });
  await symlink(tmpdir(), join(root, "link"));
  for (const cwd of ["link", "..", root]) {
    await assert.rejects(jobs.exec("s", root, { command: "pwd", cwd }, t.signal), /cwd/);
  }
  const run = await jobs.exec("s", root, { command: "printf first; printf second >&2; exit 3", wait: 0 }, t.signal);
  const query = { jobId: run.jobId, op: "wait", offset: 5 };
  await assert.rejects(jobs.read("other", query, t.signal), /Unknown job/);
  const result = await jobs.read("s", query, t.signal);
  assert.equal(result.exit, 3);
  assert.equal(result.offset, 11);
  assert.deepEqual(active, [true, false]);
  const { jobId } = await jobs.exec("s", root, { command: "sleep 30", wait: 0 }, t.signal);
  assert.equal((await jobs.read("s", { jobId, op: "cancel" }, t.signal)).exit, "SIGKILL");
  assert.deepEqual(active, [true, false, true, false]);
});
