import { copyFileSync, readdirSync, existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const mediaDir = join(root, "out", "_next", "static", "media");
if (!existsSync(mediaDir)) process.exit(0);

const files = readdirSync(mediaDir);
const aliases = [
  ["jazz_wasm_plain_bg", ".wasm"],
  ["jazz_wasm_bg", ".wasm"],
  ["jazz-broker-worker", ".js"],
];

for (const [prefix, ext] of aliases) {
  const hashed = files.find((file) => file.startsWith(`${prefix}.`) && file.endsWith(ext));
  if (hashed) {
    copyFileSync(join(mediaDir, hashed), join(mediaDir, `${prefix}${ext}`));
    console.log(`[postbuild-assets] ${prefix}${ext} <- ${hashed}`);
  }
}
