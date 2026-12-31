// Build the Serwist service worker for the static export, injecting a precache
// manifest generated from the actual files in out/.
import { build } from "esbuild";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, extname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const projectRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const outDir = join(projectRoot, "out");

function walk(dir) {
  const result = [];
  for (const entry of readdirSync(dir)) {
    const fullPath = join(dir, entry);
    const stats = statSync(fullPath);
    if (stats.isDirectory()) result.push(...walk(fullPath));
    else result.push(fullPath);
  }
  return result;
}

function urlForFile(rel) {
  const posix = rel.split("\\").join("/");
  if (posix === "index.html") return "/";
  if (posix === "chat.html") return "/chat";
  if (posix === "offline.html") return "/offline";
  return "/" + posix;
}

function buildPrecacheManifest() {
  if (!existsSync(outDir)) return [{ url: "/", revision: "dev" }, { url: "/chat", revision: "dev" }, { url: "/offline", revision: "dev" }];

  const entries = [];
  let totalBytes = 0;
  for (const fullPath of walk(outDir)) {
    const rel = relative(outDir, fullPath);
    const posix = rel.split("\\").join("/");
    if (posix === "sw.js" || posix === "_headers" || posix.endsWith(".map")) continue;
    // The browser client uses the plain WASM build; the full WASM build is cached on demand by
    // the runtime CacheFirst rule if a flow ever requests it. Keeping it out of precache halves
    // first-install download size on mobile.
    if (posix === "_next/static/media/jazz_wasm_bg.wasm") continue;
    const content = readFileSync(fullPath);
    totalBytes += content.length;
    entries.push({
      url: urlForFile(posix),
      revision: createHash("sha256").update(content).digest("hex").slice(0, 16),
    });
  }
  entries.sort((a, b) => a.url.localeCompare(b.url));
  console.log(
    `[build-sw] precache manifest: ${entries.length} files, ${(totalBytes / 1024 / 1024).toFixed(1)} MiB`,
  );
  return entries;
}

const precacheManifest = buildPrecacheManifest();

const outfile = join(projectRoot, "out", "sw.js");
mkdirSync(join(projectRoot, "out"), { recursive: true });
await build({
  entryPoints: [join(projectRoot, "src/app/sw.ts")],
  outfile,
  bundle: true,
  format: "iife",
  platform: "browser",
  target: "es2020",
  minify: true,
  define: {
    __PRECACHE_MANIFEST__: JSON.stringify(precacheManifest),
  },
  logLevel: "warning",
});

const publicSw = join(projectRoot, "public", "sw.js");
mkdirSync(dirname(publicSw), { recursive: true });
copyFileSync(outfile, publicSw);
console.log("[build-sw] Service worker built successfully!");
