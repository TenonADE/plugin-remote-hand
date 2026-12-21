import assert from "node:assert/strict";
import { test } from "node:test";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile, readFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { allowed, apply, inspect, maxBytes, sourcePaths } from "../src/files.ts";

test("filter secrets, executable config and unsafe paths", () => {
  for (const path of [".env", "x/.env.local", ".npmrc", "x/id_ed25519", "a.pem"]) {
    assert.equal(allowed(path, false), false);
    assert.ok(allowed(path, true));
  }
  for (const path of ["/outside", "../file", ".git/HEAD", "a/.claude/settings.local.json",
    ".envrc", ".mcp.json", ".codex/config.toml", ".codex/hooks.json", ".gemini/settings.json"]) {
    assert.equal(allowed(path, true), false);
  }
  assert.ok(allowed("AGENTS.md", false));
});

test("git selection and safe compare-and-swap", async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "rh-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root });
  git("init", "-q");
  await writeFile(join(root, ".gitignore"), "ignored*\n");
  await writeFile(join(root, "ignored"), "local");
  await writeFile(join(root, "binary"), "\0");
  await writeFile(join(root, "large"), Buffer.alloc(maxBytes + 1, 65));
  await writeFile(join(root, "ok"), "new");
  await symlink(tmpdir(), join(root, "out"));
  await mkdir(join(root, "sub"));
  git("update-index", "--add", "--cacheinfo", "160000," + "1".repeat(40) + ",sub");
  const paths = await sourcePaths(root, ["sub/new", "out/blocked", "ignored", "ignored2", "deleted"], t.signal);
  assert.deepEqual(paths.sort(), [".gitignore", "binary", "deleted", "large", "ok", "out"]);
  for (const path of ["binary", "large", "out", "out/foo"]) assert.equal(await inspect(root, path), undefined);
  await assert.rejects(apply(root, { path: "ok", before: "old", after: null }, {}), /changed/);
  assert.equal(await readFile(join(root, "ok"), "utf8"), "new");
});
