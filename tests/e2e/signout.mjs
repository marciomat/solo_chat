import { chromium } from "playwright";

const BASE = process.env.BASE_URL || process.argv[2] || "http://localhost:8789";
function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}

const browser = await chromium.launch({ headless: true });
const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
const page = await ctx.newPage();
let dialogMessage = "";
page.on("dialog", (dialog) => {
  dialogMessage = dialog.message();
  dialog.accept();
});

await page.goto(BASE + "/", { waitUntil: "domcontentloaded" });
const authHeaderClass = await page.locator("header").first().getAttribute("class");
assert(authHeaderClass?.includes("safe-top"), "auth header should have iOS safe-area top padding class");
await page.getByRole("button", { name: "Create new chat" }).click();
await page.getByRole("button", { name: "I saved my seed" }).waitFor({ timeout: 30000 });
await page.getByRole("button", { name: "I saved my seed" }).click();
await page.getByPlaceholder("Message").waitFor({ timeout: 30000 });
const stored = await page.evaluate(() => JSON.parse(localStorage.getItem("solo-room-v1")));

const chatHeaderClass = await page.locator("header").first().getAttribute("class");
assert(chatHeaderClass?.includes("safe-top"), "chat header should have iOS safe-area top padding class");

await page.getByPlaceholder("Message").fill("survives local sign out");
await page.getByRole("button", { name: "Send" }).click();
await page.getByText("survives local sign out", { exact: true }).waitFor({ timeout: 30000 });

// A second device joins the same room before the first device signs out.
const peerCtx = await browser.newContext();
const peerPage = await peerCtx.newPage();
await peerPage.goto(BASE + "/", { waitUntil: "domcontentloaded" });
await peerPage.getByRole("button", { name: "Use seed" }).click();
await peerPage.getByPlaceholder("Enter your 12-word seed phrase").fill(stored.seed);
await peerPage.getByRole("button", { name: "Join with seed" }).click();
await peerPage.getByText("survives local sign out", { exact: true }).waitFor({ timeout: 30000 });

// Sign out on the first device.
await page.getByRole("button", { name: "Sign out" }).click();
await page.getByRole("button", { name: "Create new chat" }).waitFor({ timeout: 30000 });
assert(dialogMessage.includes("NOT deleted"), "sign-out confirmation should say room data is not deleted");
assert(dialogMessage.includes("other devices"), "sign-out confirmation should mention other devices keep access");
assert(dialogMessage.includes("local chat data"), "sign-out confirmation should explain local data is deleted");

const localState = await page.evaluate(() => {
  const keys = [];
  for (let i = 0; i < localStorage.length; i += 1) {
    const key = localStorage.key(i);
    if (key) keys.push(key);
  }
  return {
    room: localStorage.getItem("solo-room-v1"),
    outbox: localStorage.getItem("solo-outbox-v1"),
    newSeed: localStorage.getItem("solo-new-seed-v1"),
    jazzKeys: keys.filter((key) => key.startsWith("jazz-")),
  };
});
assert(localState.room === null, "solo-room-v1 should be removed on sign out");
assert(localState.outbox === null, "solo-outbox-v1 should be removed on sign out");
assert(localState.newSeed === null, "solo-new-seed-v1 should be removed on sign out");
assert(localState.jazzKeys.length === 0, "Jazz local storage keys should be removed on sign out");

const cookies = await ctx.cookies();
assert(!cookies.some((c) => c.name === "solo_session" && c.value), "session cookie should be cleared on sign out");
console.log("sign out clears local chat data and session cookie OK");

// The other device still has access to the room data.
assert(
  (await peerPage.getByText("survives local sign out", { exact: true }).count()) > 0,
  "peer device should still see room messages after the other device signs out",
);
console.log("room data remains available on other devices OK");

// Rejoining with the saved seed restores the room and its message.
await page.getByRole("button", { name: "Use seed" }).click();
await page.getByPlaceholder("Enter your 12-word seed phrase").fill(stored.seed);
await page.getByRole("button", { name: "Join with seed" }).click();
await page.getByText("survives local sign out", { exact: true }).waitFor({ timeout: 30000 });
console.log("rejoin with saved seed after sign out OK");

await peerCtx.close();
await ctx.close();
await browser.close();
console.log("SIGN OUT TEST PASSED");
