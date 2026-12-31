import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const tests = ["smoke.mjs", "actions.mjs", "images.mjs", "hardening-offline.mjs", "signout.mjs", "legacy-cleanup.mjs"];
const baseUrl = process.env.BASE_URL || process.argv[2] || "http://localhost:8789";

for (const test of tests) {
  console.log(`\n=== ${test} (${baseUrl}) ===`);
  const result = spawnSync(process.execPath, [join(here, test)], {
    stdio: "inherit",
    env: { ...process.env, BASE_URL: baseUrl },
  });
  if (result.status !== 0) {
    process.exit(result.status ?? 1);
  }
}
console.log("\nALL E2E TESTS PASSED");
