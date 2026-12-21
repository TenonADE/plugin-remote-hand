import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { decodePluginManifest } from "@tenonade/protocol/plugin-manifest";

test("English mirror instructions and tools fit the session budget", () => {
  const manifest = decodePluginManifest(JSON.parse(readFileSync("tenon-plugin.json", "utf8")));
  const { tools, instructions } = manifest.contributes.session!;
  const entries = [...tools!.map(tool => JSON.stringify(tool)), instructions!];
  const counts = entries.map(s => Math.ceil([...s].length / 4));
  console.log("hand_exec, hand_job, hand_sync, instructions", counts);
  assert.ok(entries.every(s => !/\p{Script=Han}/u.test(s)));
  assert.ok(counts.reduce((a, b) => a + b) <= 300);
});
