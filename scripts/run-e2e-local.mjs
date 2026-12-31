import { spawn, spawnSync } from "node:child_process";
import { openSync, closeSync } from "node:fs";

const port = process.env.E2E_PORT || "8790";
const baseUrl = `http://localhost:${port}`;
const logPath = `/tmp/solo-e2e-wrangler-${port}.log`;
const env = { ...process.env, WRANGLER_HIDE_BANNER: "true" };

console.log("Applying local D1 migrations...");
const migrate = spawnSync("npx", ["wrangler", "d1", "migrations", "apply", "DB", "--local"], {
  stdio: "inherit",
  env,
});
if (migrate.status !== 0) process.exit(migrate.status ?? 1);

const logFd = openSync(logPath, "w");
const server = spawn("npx", ["wrangler", "dev", "--port", port, "--local"], {
  detached: true,
  stdio: ["ignore", logFd, logFd],
  env,
});

function stopServer() {
  try {
    process.kill(-server.pid, "SIGTERM");
  } catch {
    // Already exited.
  }
  setTimeout(() => {
    try {
      process.kill(-server.pid, "SIGKILL");
    } catch {
      // Already exited.
    }
  }, 3000).unref();
}

async function waitForHealth(timeoutMs = 90000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (server.exitCode !== null) {
      throw new Error(`wrangler dev exited early (code ${server.exitCode}); see ${logPath}`);
    }
    try {
      const response = await fetch(`${baseUrl}/api/health`);
      if (response.ok && (await response.json()).ok === true) return;
    } catch {
      // Not listening yet.
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error(`Timed out waiting for ${baseUrl}; see ${logPath}`);
}

let exitCode = 1;
try {
  console.log(`Starting local server on ${baseUrl} (log: ${logPath})...`);
  await waitForHealth();
  const result = spawnSync(process.execPath, ["tests/e2e/run-all.mjs"], {
    stdio: "inherit",
    env: { ...process.env, BASE_URL: baseUrl },
  });
  exitCode = result.status ?? 1;
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
} finally {
  stopServer();
  closeSync(logFd);
}
process.exit(exitCode);
