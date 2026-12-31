import { build } from "esbuild";
import { mkdirSync, rmSync } from "node:fs";
import path from "node:path";

const outdir = path.resolve("tests/.tmp");
rmSync(outdir, { recursive: true, force: true });
mkdirSync(outdir, { recursive: true });

await build({
  entryPoints: {
    seed: "src/lib/crypto/seed.ts",
    message: "src/lib/crypto/message.ts",
    api: "src/lib/room/api.ts",
    outbox: "src/lib/room/outbox.ts",
  },
  outdir,
  bundle: true,
  format: "esm",
  platform: "node",
  target: "node22",
  outExtension: { ".js": ".mjs" },
  tsconfig: path.resolve("tsconfig.json"),
  logLevel: "warning",
});

console.log("Built test library into tests/.tmp");
