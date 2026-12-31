import { chromium } from "playwright";
import sharp from "sharp";

const BASE = process.env.BASE_URL || process.argv[2] || "http://localhost:8789";
function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}
const imageBuffer = await sharp({
  create: { width: 640, height: 480, channels: 3, background: { r: 220, g: 40, b: 80 } },
}).png().toBuffer();

const browser = await chromium.launch({ headless: true });
const pageErrors = [];
const ctx1 = await browser.newContext();
const page1 = await ctx1.newPage();
page1.on("pageerror", (err) => pageErrors.push("p1: " + err.message));
page1.on("dialog", (dialog) => dialog.accept());

await page1.goto(BASE + "/", { waitUntil: "domcontentloaded" });
await page1.getByRole("button", { name: "Create new chat" }).click();
await page1.getByRole("button", { name: "I saved my seed" }).waitFor({ timeout: 30000 });
const seedText = await page1.locator(".grid.grid-cols-3").innerText();
const seed = seedText.replace(/\d+\.\s*/g, "").replace(/\s+/g, " ").trim();
await page1.getByRole("button", { name: "I saved my seed" }).click();

await page1.locator("input[type=file]").setInputFiles({ name: "test.png", mimeType: "image/png", buffer: imageBuffer });
await page1.getByText("Image ready to send").waitFor({ timeout: 30000 });
await page1.getByPlaceholder("Message").fill("photo caption");
await page1.getByRole("button", { name: "Send" }).click();
await page1.getByText("photo caption", { exact: true }).waitFor({ timeout: 30000 });
await page1.waitForFunction(() => {
  const img = document.querySelector('img[alt="Shared image"]');
  return img && img.complete && img.naturalWidth > 0;
}, { timeout: 30000 });
console.log("image upload/encrypt/decrypt OK");

await page1.getByRole("button", { name: "Open image full size" }).click();
await page1.getByRole("dialog", { name: "Full-size image" }).waitFor({ timeout: 10000 });
await page1.getByRole("button", { name: "Close image" }).click();
console.log("full-size viewer OK");

const ctx2 = await browser.newContext();
const page2 = await ctx2.newPage();
page2.on("pageerror", (err) => pageErrors.push("p2: " + err.message));
await page2.goto(BASE + "/", { waitUntil: "domcontentloaded" });
await page2.getByRole("button", { name: "Use seed" }).click();
await page2.getByPlaceholder("Enter your 12-word seed phrase").fill(seed);
await page2.getByRole("button", { name: "Join with seed" }).click();
await page2.getByText("photo caption", { exact: true }).waitFor({ timeout: 30000 });
await page2.waitForFunction(() => {
  const img = document.querySelector('img[alt="Shared image"]');
  return img && img.complete && img.naturalWidth > 0;
}, { timeout: 30000 });
console.log("second device image decrypt OK");

// Clipboard paste path.
await page2.evaluate((bytes) => {
  const file = new File([new Uint8Array(bytes)], "pasted.png", { type: "image/png" });
  const dt = new DataTransfer();
  dt.items.add(file);
  window.dispatchEvent(new ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true }));
}, Array.from(imageBuffer));
await page2.getByText("Image ready to send").waitFor({ timeout: 30000 });
await page2.getByRole("button", { name: "Remove image" }).click();
console.log("clipboard paste image ready OK");

// Delete single image from p1: direct Delete link opens a confirmation below it.
const deleteLink = page1.getByRole("button", { name: "Delete", exact: true }).first();
const deleteLinkBox = await deleteLink.boundingBox();
await deleteLink.click();
const deleteConfirm = page1.getByRole("dialog", { name: "Delete message confirmation" });
await deleteConfirm.waitFor({ timeout: 10000 });
const confirmText = await deleteConfirm.innerText();
assert(confirmText.includes("all users"), "delete confirmation should explain deletion is for all users");
const confirmBox = await deleteConfirm.boundingBox();
assert(deleteLinkBox && confirmBox, "missing delete link or confirmation rect");
const gapBelow = confirmBox.y - (deleteLinkBox.y + deleteLinkBox.height);
assert(gapBelow >= -2 && gapBelow < 30, `delete confirmation should appear right below Delete link (gap=${gapBelow})`);
await page1.getByRole("button", { name: "Delete for everyone" }).click();
await page1.waitForTimeout(2000);
assert((await page1.locator('img[alt="Shared image"]').count()) === 0, "p1 image still visible after delete");
await page2.waitForTimeout(2000);
assert((await page2.locator('img[alt="Shared image"]').count()) === 0, "p2 image still visible after delete");
console.log("single image delete propagated OK");

// Send another image then delete all.
await page1.locator("input[type=file]").setInputFiles({ name: "test2.png", mimeType: "image/png", buffer: imageBuffer });
await page1.getByText("Image ready to send").waitFor({ timeout: 30000 });
await page1.getByRole("button", { name: "Send" }).click();
for (const page of [page1, page2]) {
  await page.waitForFunction(() => {
    const img = document.querySelector('img[alt="Shared image"]');
    return img && img.complete && img.naturalWidth > 0;
  }, { timeout: 30000 });
}
const deleteAllReload = page1.waitForNavigation({ waitUntil: "domcontentloaded", timeout: 30000 });
await page1.getByRole("button", { name: "Delete all" }).click();
await deleteAllReload;
await page2.getByText("No messages yet. Send one to start the chat.").waitFor({ timeout: 30000 });
await page1.getByText("No messages yet. Send one to start the chat.").waitFor({ timeout: 30000 });
await page1.waitForFunction(() => {
  const btn = Array.from(document.querySelectorAll("button")).find((b) => b.textContent?.trim() === "Delete all");
  return btn && !btn.disabled;
}, { timeout: 30000 });
await page1.waitForTimeout(500);
console.log("delete-all with image propagated OK");

// Send after delete-all works.
await page1.locator("input[type=file]").setInputFiles({ name: "test3.png", mimeType: "image/png", buffer: imageBuffer });
await page1.getByText("Image ready to send").waitFor({ timeout: 30000 });
await page1.getByRole("button", { name: "Send" }).click();
await page1.waitForFunction(() => {
  const img = document.querySelector('img[alt="Shared image"]');
  return img && img.complete && img.naturalWidth > 0;
}, { timeout: 30000 });
console.log("image send after delete-all OK");

// Failed image upload cleanup: response lost after server stored object, then offline -> durable outbox retry.
const imageRoutePattern = "**/api/rooms/*/messages/*/image*";
let uploadedUrl1 = null;
let failPut1 = true;
const handler1 = async (route) => {
  const request = route.request();
  if (request.method() === "PUT" && failPut1) {
    failPut1 = false;
    uploadedUrl1 = new URL(request.url());
    await route.fetch();
    await ctx1.setOffline(true);
    await route.abort("failed");
    return;
  }
  await route.continue();
};
await page1.route(imageRoutePattern, handler1);
await page1.locator("input[type=file]").setInputFiles({ name: "orphan1.png", mimeType: "image/png", buffer: imageBuffer });
await page1.getByText("Image ready to send").waitFor({ timeout: 30000 });
await page1.getByRole("button", { name: "Send" }).click();
await page1.waitForFunction(() => {
  const raw = localStorage.getItem("solo-outbox-v1");
  return raw && raw.includes("delete-image");
}, { timeout: 15000 });
assert(uploadedUrl1, "missing uploaded image URL");
const imageGetUrl1 = uploadedUrl1.origin + uploadedUrl1.pathname;
await page1.unroute(imageRoutePattern, handler1);
await ctx1.setOffline(false);
await page1.waitForFunction(() => {
  const raw = localStorage.getItem("solo-outbox-v1");
  return !raw || raw === "[]";
}, { timeout: 30000 });
await page1.waitForFunction(async (url) => {
  const res = await fetch(url, { credentials: "include" });
  return res.status === 404;
}, imageGetUrl1, { timeout: 15000 });
await page1.getByRole("button", { name: "Remove image" }).click();
console.log("failed image upload rollback queued and retried OK");

// Failed image upload cleanup: server stored object but client lost the response, immediate rollback DELETE succeeds.
let uploadedUrl2 = null;
const onRequest2 = (request) => {
  if (request.method() === "PUT" && request.url().includes("/image")) {
    uploadedUrl2 = new URL(request.url());
  }
};
page1.on("request", onRequest2);
await page1.evaluate(() => {
  const originalFetch = window.fetch.bind(window);
  window.fetch = async (input, init) => {
    const response = await originalFetch(input, init);
    if ((init?.method || "GET").toUpperCase() === "PUT" && String(input).includes("/image")) {
      window.fetch = originalFetch;
      throw new TypeError("network connection lost");
    }
    return response;
  };
});
await page1.locator("input[type=file]").setInputFiles({ name: "orphan2.png", mimeType: "image/png", buffer: imageBuffer });
await page1.getByText("Image ready to send").waitFor({ timeout: 30000 });
await page1.getByRole("button", { name: "Send" }).click();
for (let i = 0; i < 100 && !uploadedUrl2; i++) await page1.waitForTimeout(50);
assert(uploadedUrl2, "missing uploaded image URL for immediate rollback");
const imageGetUrl2 = uploadedUrl2.origin + uploadedUrl2.pathname;
await page1.waitForFunction(async (url) => {
  const res = await fetch(url, { credentials: "include" });
  return res.status === 404;
}, imageGetUrl2, { timeout: 15000 });
page1.off("request", onRequest2);
await page1.getByRole("button", { name: "Remove image" }).click();
console.log("failed image upload immediate rollback OK");

await ctx1.close();
await ctx2.close();
await browser.close();
assert(pageErrors.length === 0, "page errors: " + pageErrors.join("; "));
console.log("IMAGES TEST PASSED");
process.exit(0);
