import { chromium, expect } from "@playwright/test";
import { once } from "node:events";
import { createApp } from "../server/app.js";
import assert from "node:assert/strict";
const app = await createApp({ storage: ":memory:" });
const server = app.listen(0, "127.0.0.1");
await once(server, "listening");
const browser = await chromium.launch({
  headless: true,
  ...(process.env.CHROMIUM_PATH
    ? { executablePath: process.env.CHROMIUM_PATH }
    : {}),
});
try {
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  const errors = [],
    pending = new Set();
  page.on("request", (request) => {
    if (request.url().includes("/api/")) pending.add(request);
  });
  page.on("requestfinished", (request) => pending.delete(request));
  page.on("requestfailed", (request) => pending.delete(request));
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto("http://127.0.0.1:" + server.address().port);
  const password = "emoji browser test password";
  async function unlock() {
    await page.locator("input[type=password]").fill(password);
    await page.locator(".auth-submit").click();
  }
  await unlock();
  await page
    .getByRole("button", { name: "Download encrypted account", exact: true })
    .click();
  await page
    .getByRole("button", { name: "Continue to chats", exact: true })
    .click();
  await page.getByRole("button", { name: "New chat", exact: true }).click();
  await page
    .getByRole("textbox", { name: "Chat name", exact: true })
    .fill("Emoji chat");
  await page.getByRole("button", { name: "Create chat", exact: true }).click();
  for (const message of ["👩🏽‍💻", "🇺🇦 ❤️", "😀😀😀", "hello 😀"]) {
    await page
      .getByRole("textbox", { name: "Message", exact: true })
      .fill(message);
    await page.getByRole("button", { name: "Send", exact: true }).click();
    await page
      .locator(".bubble p")
      .getByText(message, { exact: true })
      .waitFor();
  }
  await expect(page.locator(".emoji-sticker")).toHaveCount(2);
  const style = await page
    .locator(".emoji-sticker")
    .first()
    .evaluate((element) => ({
      background: getComputedStyle(element).backgroundColor,
      size: parseFloat(getComputedStyle(element.querySelector("p")).fontSize),
    }));
  assert.equal(style.background, "rgba(0, 0, 0, 0)");
  assert.ok(style.size >= 48);
  assert.equal(
    await page.evaluate(
      () => document.documentElement.scrollWidth > innerWidth,
    ),
    false,
  );
  await page.screenshot({ path: "/tmp/farchat-emoji-stickers.png" });
  await page.reload();
  await unlock();
  await page
    .getByRole("button", { name: "Open Emoji chat", exact: true })
    .click();
  await expect(page.locator(".emoji-sticker")).toHaveCount(2, {
    timeout: 15000,
  });
  assert.deepEqual(errors, []);
  await page.route("**/api/**", (route) => route.abort());
  await expect.poll(() => pending.size).toBe(0);
  console.log(
    "PASS: large emoji stickers, normal mixed text/three emoji, mobile layout and encrypted history reload",
  );
} finally {
  await browser.close();
  await new Promise((resolve) => server.close(resolve));
  await app.db.close();
}
