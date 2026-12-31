import { chromium } from "playwright";
import sharp from "sharp";
import { mnemonicToEntropy } from "@scure/bip39";
import { wordlist } from "@scure/bip39/wordlists/english.js";

const BASE = process.env.BASE_URL || process.argv[2] || "http://localhost:8789";
function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}
const imageBuffer = await sharp({
  create: { width: 320, height: 240, channels: 3, background: { r: 30, g: 140, b: 220 } },
}).png().toBuffer();

const health = await fetch(`${BASE}/api/health`).then((r) => r.json());
assert(health.ok === true, "health check failed");
console.log("health OK");

const evil = await fetch(`${BASE}/api/rooms`, {
  method: "POST",
  headers: { Origin: "http://evil.example", "Content-Type": "application/json" },
  body: JSON.stringify({}),
});
assert(evil.status === 403, `cross-origin create should be 403, got ${evil.status}`);
console.log("cross-origin rejected OK");

const browser = await chromium.launch({ headless: true });
const errors = [];
const ctx1 = await browser.newContext({ viewport: { width: 390, height: 844 } });
const page1 = await ctx1.newPage();
page1.on("pageerror", (e) => errors.push("p1: " + e.message));
page1.on("dialog", (d) => d.accept());

await page1.goto(BASE + "/", { waitUntil: "domcontentloaded" });
await page1.getByRole("button", { name: "Create new chat" }).click();
await page1.getByRole("button", { name: "I saved my seed" }).waitFor({ timeout: 30000 });
const seed = (await page1.locator(".grid.grid-cols-3").innerText()).replace(/\d+\.\s*/g, "").replace(/\s+/g, " ").trim();
await page1.getByRole("button", { name: "I saved my seed" }).click();
await page1.getByPlaceholder("Message").waitFor({ timeout: 30000 });
const stored = await page1.evaluate(() => JSON.parse(localStorage.getItem("solo-room-v1")));
assert(stored && stored.seed === seed, "stored room seed mismatch");

const cookies = await ctx1.cookies();
const session = cookies.find((c) => c.name === "solo_session");
assert(session, "missing solo_session cookie");
assert(!cookies.some((c) => c.name === "solo_room"), "legacy cookie present");
assert(/^[A-Za-z0-9_-]{43}$/.test(session.value), "session cookie not opaque");
console.log("create room + opaque session OK");

async function sendText(page, text) {
  await page.getByPlaceholder("Message").fill(text);
  await page.getByRole("button", { name: "Send" }).click();
  await page.getByText(text, { exact: true }).waitFor({ timeout: 30000 });
}

await sendText(page1, "smoke hello");
await page1.waitForTimeout(1000);

const ctx2 = await browser.newContext({ viewport: { width: 390, height: 844 } });
const page2 = await ctx2.newPage();
page2.on("pageerror", (e) => errors.push("p2: " + e.message));
await page2.goto(BASE + "/", { waitUntil: "domcontentloaded" });
await page2.getByRole("button", { name: "Use seed" }).click();
await page2.getByPlaceholder("Enter your 12-word seed phrase").fill(seed);
await page2.getByRole("button", { name: "Join with seed" }).click();
await page2.getByText("smoke hello", { exact: true }).waitFor({ timeout: 30000 });
await page2.getByPlaceholder("Message").waitFor({ timeout: 30000 });
console.log("join by seed + sync OK");

await sendText(page2, "smoke reply");
await page1.getByText("smoke reply", { exact: true }).waitFor({ timeout: 30000 });
console.log("two-way sync OK");

await page1.locator("input[type=file]").setInputFiles({ name: "smoke.png", mimeType: "image/png", buffer: imageBuffer });
await page1.getByText("Image ready to send").waitFor({ timeout: 30000 });
await page1.getByPlaceholder("Message").fill("smoke photo");
await page1.getByRole("button", { name: "Send" }).click();
await page1.getByText("smoke photo", { exact: true }).waitFor({ timeout: 30000 });
for (const [name, page] of [["p1", page1], ["p2", page2]]) {
  await page.waitForFunction(() => {
    const img = document.querySelector('img[alt="Shared image"]');
    return img && img.complete && img.naturalWidth > 0;
  }, { timeout: 30000 });
  console.log(`image decrypted on ${name} OK`);
}

await page1.getByRole("button", { name: "Open image full size" }).click();
await page1.getByRole("dialog", { name: "Full-size image" }).waitFor({ timeout: 10000 });
await page1.getByRole("button", { name: "Close image" }).click();
console.log("full-size viewer OK");

await page1.getByText("smoke photo", { exact: true }).click({ button: "right" });
await page1.getByText("Message actions").waitFor({ timeout: 10000 });
await page1.getByRole("button", { name: "Delete message" }).click();
await page1.getByRole("button", { name: "Delete for everyone" }).click();
await page1.waitForFunction(() => !document.body.innerText.includes("smoke photo"), { timeout: 20000 });
await page2.waitForFunction(() => !document.body.innerText.includes("smoke photo"), { timeout: 30000 });
console.log("right-click delete propagated OK");

const deleteAllReload = page1.waitForNavigation({ waitUntil: "domcontentloaded", timeout: 30000 });
await page1.getByRole("button", { name: "Delete all" }).click();
await deleteAllReload;
await page1.getByText("No messages yet. Send one to start the chat.").waitFor({ timeout: 30000 });
await page2.getByText("No messages yet. Send one to start the chat.").waitFor({ timeout: 30000 });
await page1.waitForFunction(() => {
  const btn = Array.from(document.querySelectorAll("button")).find((b) => b.textContent?.trim() === "Delete all");
  return btn && !btn.disabled;
}, { timeout: 30000 });
await sendText(page1, "after delete all");
await page2.getByText("after delete all", { exact: true }).waitFor({ timeout: 30000 });
console.log("delete-all epoch + send again OK");

const entropy = mnemonicToEntropy(seed, wordlist);
const invite = `${BASE}/chat#v=1&r=${stored.roomId}&k=${Buffer.from(entropy).toString("base64url")}`;
const ctx3 = await browser.newContext();
const page3 = await ctx3.newPage();
await page3.goto(invite, { waitUntil: "domcontentloaded" });
await page3.getByText("after delete all", { exact: true }).waitFor({ timeout: 30000 });
assert((await page3.evaluate(() => location.hash)) === "", "invite hash not scrubbed");
console.log("invite link auto-join OK");

const logoutRes = await fetch(`${BASE}/api/session/logout`, {
  method: "POST",
  headers: { Cookie: `solo_session=${session.value}`, Origin: BASE },
});
assert(logoutRes.ok, `logout failed: ${logoutRes.status}`);
const afterLogout = await fetch(`${BASE}/api/rooms/${stored.roomId}/messages`, {
  method: "DELETE",
  headers: { Cookie: `solo_session=${session.value}`, Origin: BASE },
});
assert(afterLogout.status === 401, `revoked session should be 401, got ${afterLogout.status}`);
console.log("logout revocation OK");

await ctx1.close();
await ctx2.close();
await ctx3.close();
await browser.close();
assert(errors.length === 0, "page errors: " + errors.join("; "));
console.log("SMOKE TEST PASSED");
process.exit(0);
