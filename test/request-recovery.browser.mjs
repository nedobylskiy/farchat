import { chromium, expect } from "@playwright/test";
import { once } from "node:events";
import assert from "node:assert/strict";
import { createApp } from "../server/app.js";
const external = process.env.BROWSER_BASE_URL;
const app = external ? null : await createApp({ storage: ":memory:" });
const server = app?.listen(0, "127.0.0.1");
if (server) await once(server, "listening");
const browser = await chromium.launch({
  headless: true,
  ...(process.env.CHROMIUM_PATH
    ? { executablePath: process.env.CHROMIUM_PATH }
    : {}),
});
try {
  const page = await browser.newPage(),
    errors = [],
    pending = new Set();
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("request", (request) => {
    if (request.url().includes("/api/")) pending.add(request);
  });
  page.on("requestfinished", (request) => pending.delete(request));
  page.on("requestfailed", (request) => pending.delete(request));
  await page.goto(external || "http://127.0.0.1:" + server.address().port);
  await page.locator("input[type=password]").fill("request recovery password");
  await page.locator(".auth-submit").click();
  await page
    .getByRole("button", { name: "Download encrypted account", exact: true })
    .click();
  await page
    .getByRole("button", { name: "Continue to chats", exact: true })
    .click();
  await page.getByRole("button", { name: "New chat", exact: true }).click();
  await page
    .getByRole("textbox", { name: "Chat name", exact: true })
    .fill("Request recovery");
  await page.getByRole("button", { name: "Create chat", exact: true }).click();
  await page.getByRole("dialog").waitFor({ state: "hidden" });
  await expect(page.locator(".new-chat-button")).toBeEnabled();
  let readRoute,
    writeRoute,
    resolveRead,
    resolveWrite,
    blockRead = true,
    blockWrite = false;
  const readHeld = new Promise((resolve) => {
    resolveRead = resolve;
  });
  const writeHeld = new Promise((resolve) => {
    resolveWrite = resolve;
  });
  await page.route("**/api/rooms/**", (route) => {
    const request = route.request();
    if (blockRead && request.method() === "GET") {
      blockRead = false;
      readRoute = route;
      resolveRead();
      return;
    }
    if (
      blockWrite &&
      request.method() === "POST" &&
      request.postDataJSON()?.action === "invite"
    ) {
      blockWrite = false;
      writeRoute = route;
      resolveWrite();
      return;
    }
    return route.continue();
  });
  await page
    .getByRole("button", { name: "Open Request recovery", exact: true })
    .click();
  await readHeld;
  await page.getByRole("button", { name: "Chat menu", exact: true }).click();
  const details = page.getByRole("dialog", {
    name: "Chat details",
    exact: true,
  });
  for (const name of [/^Invite/, /^Rotate key/, /^About me/])
    await expect(details.getByRole("button", { name })).toBeEnabled();
  const response = page.waitForResponse(
    (response) =>
      response.request().method() === "GET" &&
      response.url().includes("/api/rooms/"),
  );
  await readRoute.continue();
  await response;
  // A real pending request is aborted by the production timeout, with no sleep.
  await page.clock.install();
  blockWrite = true;
  await details.getByRole("button", { name: /^Invite/ }).click();
  await writeHeld;
  await expect(details.getByRole("status")).toContainText(
    "Completing the current action",
  );
  await expect(
    details.getByRole("button", { name: /^About me/ }),
  ).toBeDisabled();
  await page.clock.fastForward(31000);
  await expect(details.getByRole("alert")).toContainText(
    "did not respond in time",
  );
  for (const name of [/^Invite/, /^Rotate key/, /^About me/])
    await expect(details.getByRole("button", { name })).toBeEnabled();
  await writeRoute.abort().catch(() => {});
  await details.getByRole("button", { name: /^Invite/ }).click();
  await expect(
    page.getByRole("textbox", { name: "Invitation link", exact: true }),
  ).toHaveValue(/#i=[A-Za-z0-9_-]{43}$/);
  await page.getByRole("button", { name: "Close dialog", exact: true }).click();
  await page.getByRole("button", { name: "Chat menu", exact: true }).click();
  await details.getByRole("button", { name: /^About me/ }).click();
  await expect(
    page.getByRole("textbox", { name: "Nickname", exact: true }),
  ).toBeVisible();
  assert.deepEqual(errors, []);
  await page.route("**/api/**", (route) => route.abort());
  await expect.poll(() => pending.size).toBe(0);
  console.log(
    "PASS: stalled chat reads do not disable menu actions; pending writes time out, explain busy state and allow retry",
  );
} finally {
  await browser.close();
  if (server) await new Promise((resolve) => server.close(resolve));
  if (app) await app.db.close();
}
