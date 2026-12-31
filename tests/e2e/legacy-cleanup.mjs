import { chromium } from "playwright";

const BASE = process.env.BASE_URL || process.argv[2] || "http://localhost:8789";
function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}

const browser = await chromium.launch({ headless: true });
const ctx = await browser.newContext();
const page = await ctx.newPage();

// Seed Classic-era data on the same origin without booting the app.
await page.goto(BASE + "/manifest.webmanifest", { waitUntil: "domcontentloaded" });
await page.evaluate(async () => {
  localStorage.setItem("solo-chat-auth-storage", "classic-secret");
  localStorage.setItem("solo-chat-room:abc", "classic-room-id");
  localStorage.setItem("solo-chat-unread-messages", "[]");
  localStorage.setItem("solo-username", "old-user");
  localStorage.setItem("solo-notifications-enabled", "true");
  localStorage.setItem("solo-device-id", "keep-device-id");

  await new Promise((resolve, reject) => {
    const request = indexedDB.open("jazz-storage", 1);
    request.onupgradeneeded = () => request.result.createObjectStore("classic");
    request.onsuccess = () => {
      request.result.close();
      resolve();
    };
    request.onerror = () => reject(request.error);
  });

  for (const name of ["pages-cache", "js-chunks-cache", "assets-cache", "static-cache"]) {
    const cache = await caches.open(name);
    await cache.put("/classic", new Response("old"));
  }
});

await page.goto(BASE + "/", { waitUntil: "domcontentloaded" });
await page.getByRole("button", { name: "Create new chat" }).waitFor({ timeout: 30000 });
await page.waitForFunction(() => localStorage.getItem("solo-classic-cleanup-v1") === "1", {
  timeout: 15000,
});

const remaining = await page.evaluate(async () => {
  const ls = Object.keys(localStorage);
  const dbs = (await indexedDB.databases()).map((db) => db.name);
  const cacheNames = await caches.keys();
  return { ls, dbs, cacheNames };
});

assert(!remaining.ls.some((key) => key.startsWith("solo-chat-")), "Classic localStorage keys remain: " + remaining.ls.join(","));
assert(!remaining.ls.includes("solo-username"), "solo-username remains");
assert(!remaining.ls.includes("solo-notifications-enabled"), "solo-notifications-enabled remains");
assert(remaining.ls.includes("solo-device-id"), "new-format solo-device-id was deleted");
assert(!remaining.dbs.includes("jazz-storage"), "Classic IndexedDB database remains");
for (const legacyCache of ["pages-cache", "js-chunks-cache", "assets-cache", "static-cache"]) {
  assert(!remaining.cacheNames.includes(legacyCache), `Classic cache remains: ${legacyCache}`);
}
assert(remaining.ls.includes("solo-classic-cleanup-v1"), "cleanup flag missing");
console.log("legacy Classic storage/database/cache cleanup OK");

// Old Classic ?room= links redirect to the new home screen.
await page.goto(BASE + "/chat?room=old-room-id&new=1", { waitUntil: "domcontentloaded" });
await page.getByRole("button", { name: "Create new chat" }).waitFor({ timeout: 30000 });
await page.waitForFunction(() => location.pathname === "/" && location.search === "", { timeout: 10000 });
console.log("legacy ?room= link redirect OK");

await ctx.close();
await browser.close();
console.log("LEGACY CLEANUP TEST PASSED");
process.exit(0);
