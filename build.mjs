import { copyFile } from "node:fs/promises";
import { build } from "esbuild";

await build({
  entryPoints: ["src/main.ts"], outfile: "package/dist/main.mjs",
  bundle: true, platform: "node", target: "node24", format: "esm", logLevel: "info",
});
await copyFile("tenon-plugin.json", "package/tenon-plugin.json");
