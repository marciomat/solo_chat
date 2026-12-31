import { chromium } from "playwright";

const BASE = process.env.BASE_URL || process.argv[2] || "http://localhost:8789";
function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}

const browser = await chromium.launch({ headless: true });

async function createRoom(page) {
  await page.goto(BASE + "/", { waitUntil: "domcontentloaded" });
  await page.getByRole("button", { name: "Create new chat" }).click();
  await page.getByRole("button", { name: "I saved my seed" }).waitFor({ timeout: 30000 });
  await page.getByRole("button", { name: "I saved my seed" }).click();
  await page.getByPlaceholder("Message").waitFor({ timeout: 30000 });
  return page.evaluate(() => JSON.parse(localStorage.getItem("solo-room-v1")));
}

async function sendMessage(page, text) {
  await page.getByPlaceholder("Message").fill(text);
  await page.getByRole("button", { name: "Send" }).click();
  await page.getByText(text, { exact: true }).waitFor({ timeout: 30000 });
}

async function waitForServiceWorkerControl(page) {
  await page.evaluate(async () => {
    if (!("serviceWorker" in navigator)) return;
    await navigator.serviceWorker.ready;
    if (!navigator.serviceWorker.controller) {
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, 15000);
        navigator.serviceWorker.addEventListener(
          "controllerchange",
          () => {
            clearTimeout(timer);
            resolve();
          },
          { once: true },
        );
      });
    }
  });
}

async function joinBySeed(seed) {
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  await page.goto(BASE + "/", { waitUntil: "domcontentloaded" });
  await page.getByRole("button", { name: "Use seed" }).click();
  await page.getByPlaceholder("Enter your 12-word seed phrase").fill(seed);
  await page.getByRole("button", { name: "Join with seed" }).click();
  await page.getByPlaceholder("Message").waitFor({ timeout: 30000 });
  return { ctx, page };
}

// --- 1. Session cookie and API hardening ---
const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
const page = await ctx.newPage();
const pageErrors = [];
page.on("dialog", (dialog) => dialog.accept());
page.on("pageerror", (err) => pageErrors.push(err.message));
const stored = await createRoom(page);
await waitForServiceWorkerControl(page);
const cookies = await ctx.cookies();
const sessionCookie = cookies.find((c) => c.name === "solo_session");
assert(sessionCookie, "missing solo_session cookie");
assert(!cookies.some((c) => c.name === "solo_room"), "legacy solo_room cookie should not be set");
assert(/^[A-Za-z0-9_-]{43}$/.test(sessionCookie.value), "session cookie should be 32 random bytes base64url");
assert(!sessionCookie.value.includes(stored.roomId), "session cookie must not embed roomId");
console.log("auth: opaque random session cookie OK");

const authHeaders = { Cookie: `solo_session=${sessionCookie.value}`, Origin: BASE };
const evilRes = await fetch(`${BASE}/api/rooms/${stored.roomId}/messages`, {
  method: "DELETE",
  headers: { Cookie: `solo_session=${sessionCookie.value}`, Origin: "http://evil.example" },
});
assert(evilRes.status === 403, `cross-origin delete should be 403, got ${evilRes.status}`);
console.log("auth: cross-origin request rejected OK");

const staleImageRes = await fetch(`${BASE}/api/rooms/${stored.roomId}/messages/${crypto.randomUUID()}/image?epoch=999`, {
  method: "PUT",
  headers: { ...authHeaders, "Content-Type": "application/octet-stream" },
  body: new Uint8Array([1, 2, 3]),
});
assert(staleImageRes.status === 409, `stale epoch image upload should be 409, got ${staleImageRes.status}`);
assert((await staleImageRes.json()).error === "stale_epoch", "stale epoch error mismatch");
console.log("auth: stale epoch image upload rejected OK");

const wrongRoomId = "99999999-9999-4999-8999-999999999999";
const wrongRoomRes = await fetch(`${BASE}/api/rooms/${wrongRoomId}/messages`, {
  method: "DELETE",
  headers: authHeaders,
});
assert(wrongRoomRes.status === 403, `wrong room delete should be 403, got ${wrongRoomRes.status}`);
const unauthorizedRes = await fetch(`${BASE}/api/rooms/${stored.roomId}/messages`, {
  method: "DELETE",
  headers: { Origin: BASE },
});
assert(unauthorizedRes.status === 401, `unauthenticated delete should be 401, got ${unauthorizedRes.status}`);
console.log("auth: wrong room and unauthenticated requests rejected OK");

// --- 2. Offline delete-one with durable outbox ---
await sendMessage(page, "keep me");
await sendMessage(page, "delete offline");
await page.waitForTimeout(1200);
await ctx.setOffline(true);
await page.getByText("delete offline", { exact: true }).click({ button: "right" });
await page.getByRole("button", { name: "Delete message" }).click();
await page.getByRole("button", { name: "Delete for everyone" }).click();
await page.waitForFunction(() => !document.body.innerText.includes("delete offline"), { timeout: 15000 });
assert(await page.getByText("keep me", { exact: true }).isVisible(), "keep me should remain visible");
const outboxBefore = await page.evaluate(() => localStorage.getItem("solo-outbox-v1"));
assert(outboxBefore && outboxBefore.includes("delete-message"), "offline delete should be queued in outbox");
console.log("offline delete-one hidden and queued OK");

await page.reload({ waitUntil: "domcontentloaded" });
await page.getByText("keep me", { exact: true }).waitFor({ timeout: 30000 });
assert(!(await page.getByText("delete offline", { exact: true }).count()), "offline delete should stay hidden after reload");
console.log("offline delete-one persists across reload OK");

await ctx.setOffline(false);
await page.waitForFunction(() => {
  const raw = localStorage.getItem("solo-outbox-v1");
  return !raw || raw === "[]";
}, { timeout: 30000 });
console.log("outbox flushed when back online OK");

const peer = await joinBySeed(stored.seed);
await peer.page.getByText("keep me", { exact: true }).waitFor({ timeout: 30000 });
assert(!(await peer.page.getByText("delete offline", { exact: true }).count()), "deleted message should not reach peer");
await peer.ctx.close();
console.log("peer confirms delete-one propagated OK");

// --- 3. Offline delete-all ---
await sendMessage(page, "clear all offline");
await page.waitForTimeout(1000);
await ctx.setOffline(true);
await page.getByRole("button", { name: "Delete all" }).click();
await page.getByText("Chat will be cleared when you're back online.").waitFor({ timeout: 15000 });
assert(await page.getByPlaceholder("Clearing when online…").isDisabled(), "input should be disabled while delete-all is pending");
assert(!(await page.getByText("keep me", { exact: true }).count()), "delete-all should hide messages immediately");
console.log("offline delete-all hidden and pending OK");

await page.reload({ waitUntil: "domcontentloaded" });
await page.getByText("Chat will be cleared when you're back online.").waitFor({ timeout: 30000 });
assert(await page.getByPlaceholder("Clearing when online…").isDisabled(), "pending delete-all should persist after reload");
console.log("offline delete-all persists across reload OK");

await ctx.setOffline(false);
await page.getByPlaceholder("Message").waitFor({ timeout: 45000 });
await page.getByText("No messages yet. Send one to start the chat.").waitFor({ timeout: 30000 });
assert(!(await page.getByPlaceholder("Message").isDisabled()), "input should be enabled after delete-all completes");
await sendMessage(page, "after offline clear");
console.log("offline delete-all completed and room usable OK");

// --- 4. New chat lifecycle ---
const oldSeed = stored.seed;
await page.getByRole("button", { name: "New chat" }).click();
await page.getByRole("button", { name: "I saved my seed" }).waitFor({ timeout: 30000 });
const newStored = await page.evaluate(() => JSON.parse(localStorage.getItem("solo-room-v1")));
assert(newStored.seed !== oldSeed, "new chat should generate a new seed");
assert(newStored.roomId !== stored.roomId, "new chat should create a new room");
assert(!(await page.getByText("after offline clear", { exact: true }).count()), "old messages should not show in new room");
await page.getByRole("button", { name: "I saved my seed" }).click();
await sendMessage(page, "new room message");
console.log("new chat replaced active room with fresh seed OK");
await ctx.close();

// --- 5. Logout revokes the session ---
const authCtx = await browser.newContext();
const authPage = await authCtx.newPage();
const authStored = await createRoom(authPage);
const authCookies = await authCtx.cookies();
const authSession = authCookies.find((c) => c.name === "solo_session");
assert(authSession, "missing session cookie for logout test");
const logoutRes = await fetch(`${BASE}/api/session/logout`, {
  method: "POST",
  headers: { Cookie: `solo_session=${authSession.value}`, Origin: BASE },
});
assert(logoutRes.ok, `logout failed: ${logoutRes.status}`);
const afterLogout = await fetch(`${BASE}/api/rooms/${authStored.roomId}/messages`, {
  method: "DELETE",
  headers: { Cookie: `solo_session=${authSession.value}`, Origin: BASE },
});
assert(afterLogout.status === 401, `revoked session should be 401, got ${afterLogout.status}`);
await authCtx.close();
console.log("logout revokes session OK");

await browser.close();
assert(pageErrors.length === 0, "page errors: " + pageErrors.join("; "));
console.log("HARDENING + OFFLINE + LIFECYCLE TEST PASSED");
process.exit(0);
