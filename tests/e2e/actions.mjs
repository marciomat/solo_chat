import { chromium } from "playwright";
import sharp from "sharp";

const BASE = process.env.BASE_URL || process.argv[2] || "http://localhost:8789";
const imageBuffer = await sharp({
  create: { width: 320, height: 240, channels: 3, background: { r: 40, g: 120, b: 220 } },
}).png().toBuffer();

function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}

const browser = await chromium.launch({ headless: true });
const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
await ctx.grantPermissions(["clipboard-read", "clipboard-write"]);
const page = await ctx.newPage();
const pageErrors = [];
page.on("pageerror", (error) => pageErrors.push(error.message));

async function longPress(locator) {
  const box = await locator.boundingBox();
  if (!box) throw new Error("no bounding box for long press target");
  const x = box.x + box.width / 2;
  const y = box.y + box.height / 2;
  await locator.evaluate((el, pt) => {
    el.dispatchEvent(new PointerEvent("pointerdown", {
      bubbles: true,
      cancelable: true,
      pointerType: "touch",
      pointerId: 1,
      isPrimary: true,
      button: 0,
      clientX: pt.x,
      clientY: pt.y,
    }));
  }, { x, y });
  await page.waitForTimeout(650);
  await locator.evaluate((el, pt) => {
    el.dispatchEvent(new PointerEvent("pointerup", {
      bubbles: true,
      cancelable: true,
      pointerType: "touch",
      pointerId: 1,
      isPrimary: true,
      button: 0,
      clientX: pt.x,
      clientY: pt.y,
    }));
  }, { x, y });
}

async function assertPopoverAdjacentAndInViewport(bubble) {
  const b = await bubble.boundingBox();
  const m = await page.locator("div.fixed.z-\\[70\\]").boundingBox();
  assert(b && m, "missing bubble or popover rect");
  assert(m.x >= 0 && m.y >= 0 && m.x + m.width <= 390 && m.y + m.height <= 844, "popover out of viewport");
  const gapBelow = m.y - (b.y + b.height);
  const gapAbove = b.y - (m.y + m.height);
  const adjacent = (gapBelow >= -2 && gapBelow < 30) || (gapAbove >= -2 && gapAbove < 30);
  assert(adjacent, `popover not adjacent: gaps above=${gapAbove}, below=${gapBelow}`);
}

await page.goto(BASE + "/", { waitUntil: "domcontentloaded" });
await page.getByRole("button", { name: "Create new chat" }).click();
await page.getByRole("button", { name: "I saved my seed" }).waitFor({ timeout: 30000 });
await page.getByRole("button", { name: "I saved my seed" }).click();

await page.getByPlaceholder("Message").fill("long press text");
await page.getByRole("button", { name: "Send" }).click();
await page.getByText("long press text", { exact: true }).waitFor({ timeout: 30000 });
await page.waitForTimeout(1000);

// Touch long-press opens the message action popover.
await longPress(page.getByText("long press text", { exact: true }));
await page.getByText("Message actions").waitFor({ timeout: 10000 });
await assertPopoverAdjacentAndInViewport(page.getByText("long press text", { exact: true }));
await page.getByRole("button", { name: "Copy text" }).click();
await page.getByText("Text copied").waitFor({ timeout: 10000 });
const clipText = await page.evaluate(() => navigator.clipboard.readText());
assert(clipText === "long press text", `clipboard text mismatch: ${clipText}`);
console.log("text long-press, copy and popover position OK");

// Image message: long-press -> copy image as PNG.
await page.locator("input[type=file]").setInputFiles({ name: "test.png", mimeType: "image/png", buffer: imageBuffer });
await page.getByText("Image ready to send").waitFor({ timeout: 30000 });
await page.getByRole("button", { name: "Send" }).click();
await page.waitForFunction(() => {
  const img = document.querySelector('img[alt="Shared image"]');
  return img && img.complete && img.naturalWidth > 0;
}, { timeout: 30000 });
await page.waitForTimeout(1000);

await longPress(page.locator('img[alt="Shared image"]'));
await page.getByText("Message actions").waitFor({ timeout: 10000 });
await page.waitForFunction(() => {
  const btn = Array.from(document.querySelectorAll("button")).find((b) => b.textContent?.trim() === "Copy image");
  return btn && !btn.disabled;
}, { timeout: 15000 });
await page.getByRole("button", { name: "Copy image" }).click();
await page.getByText("Image copied").waitFor({ timeout: 10000 });
const clipTypes = await page.evaluate(async () => {
  const items = await navigator.clipboard.read();
  return items.flatMap((item) => item.types);
});
assert(clipTypes.includes("image/png"), `clipboard missing image/png: ${clipTypes.join(",")}`);
console.log("image long-press and PNG clipboard copy OK");

// Delete image from the popover.
await longPress(page.locator('img[alt="Shared image"]'));
await page.getByText("Message actions").waitFor({ timeout: 10000 });
await page.getByRole("button", { name: "Delete message" }).click();
await page.getByRole("button", { name: "Delete for everyone" }).click();
await page.waitForFunction(() => !document.querySelector('img[alt="Shared image"]'), { timeout: 20000 });
console.log("delete image from long-press popover OK");

// Desktop right-click on text opens the same adjacent popover; mouse hold must not open it.
const textBubble = page.getByText("long press text", { exact: true });
await textBubble.hover();
await page.mouse.down();
await page.waitForTimeout(700);
await page.mouse.up();
assert((await page.getByText("Message actions").count()) === 0, "mouse hold must not trigger long-press menu");

await textBubble.click({ button: "right" });
await page.getByText("Message actions").waitFor({ timeout: 10000 });
await assertPopoverAdjacentAndInViewport(textBubble);
await page.getByRole("button", { name: "Delete message" }).click();
await page.getByRole("button", { name: "Delete for everyone" }).click();
await page.getByText("No messages yet. Send one to start the chat.").waitFor({ timeout: 20000 });
console.log("right-click popover and delete OK");

await ctx.close();
await browser.close();
assert(pageErrors.length === 0, "page errors: " + pageErrors.join("; "));
console.log("ACTIONS TEST PASSED");
process.exit(0);
