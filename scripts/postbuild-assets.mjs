import { copyFileSync, existsSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { dirname, extname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const outDir = join(root, "out");
const mediaDir = join(outDir, "_next", "static", "media");
if (!existsSync(mediaDir)) process.exit(0);

const aliases = [
  { prefix: "jazz_wasm_plain_bg", ext: ".wasm", target: "jazz_wasm_plain_bg.wasm" },
  { prefix: "jazz_wasm_bg", ext: ".wasm", target: "jazz_wasm_bg.wasm" },
  { prefix: "jazz-broker-worker", ext: ".js", target: "jazz-broker-worker.js" },
];

const files = readdirSync(mediaDir);
const replacements = [];

for (const { prefix, ext, target } of aliases) {
  const hashed = files.find(
    (file) => file.startsWith(`${prefix}.`) && file.endsWith(ext) && file !== target,
  );
  if (!hashed) continue;

  const hashedPath = join(mediaDir, hashed);
  const targetPath = join(mediaDir, target);
  if (hashedPath !== targetPath) {
    // Keep a single canonical copy instead of shipping both hashed and unhashed WASM/worker assets.
    renameSync(hashedPath, targetPath);
    replacements.push([hashed, target]);
    console.log(`[postbuild-assets] ${hashed} -> ${target}`);
  }
}

if (replacements.length > 0) {
  const textExts = new Set([
    ".js",
    ".mjs",
    ".css",
    ".html",
    ".txt",
    ".json",
    ".webmanifest",
    ".xml",
    ".svg",
  ]);
  let rewrittenFiles = 0;

  const walk = (dir) => {
    for (const entry of readdirSync(dir)) {
      const fullPath = join(dir, entry);
      const stats = statSync(fullPath);
      if (stats.isDirectory()) {
        walk(fullPath);
        continue;
      }
      const rel = relative(outDir, fullPath);
      if (rel === "sw.js" || !textExts.has(extname(fullPath))) continue;
      let content = readFileSync(fullPath, "utf8");
      let changed = false;
      for (const [from, to] of replacements) {
        if (content.includes(from)) {
          content = content.split(from).join(to);
          changed = true;
        }
      }
      if (changed) {
        writeFileSync(fullPath, content);
        rewrittenFiles += 1;
      }
    }
  };

  walk(outDir);
  console.log(`[postbuild-assets] rewrote ${rewrittenFiles} files to use canonical asset names`);
}
