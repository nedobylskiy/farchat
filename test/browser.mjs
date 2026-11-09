import { chromium, expect } from "@playwright/test";
import { createApp } from "../server/app.js";
import { once } from "node:events";
import assert from "node:assert/strict";
import * as C from "../shared/crypto.js";
const externalOrigin = process.env.BROWSER_BASE_URL;
const app = externalOrigin ? null : await createApp({ storage: ":memory:" });
const server = app?.listen(0, "127.0.0.1");
if (server) await once(server, "listening");
const browser = await chromium.launch({
  headless: true,
  ...(process.env.CHROMIUM_PATH
    ? { executablePath: process.env.CHROMIUM_PATH }
    : {}),
});
try {
  const origin = externalOrigin || "http://127.0.0.1:" + server.address().port;
  const alice = await browser.newContext(),
    bob = await browser.newContext();
  const a = await alice.newPage(),
    b = await bob.newPage(),
    errors = [],
    outgoing = [];
  for (const page of [a, b]) {
    page.on("pageerror", (e) => errors.push(e.message));
    page.on("request", (r) => {
      if (r.url().includes("/api/")) outgoing.push(r.postData() || "");
    });
  }
  async function unlock(p) {
    await p.locator("input[type=password]").fill("long test password 123");
    await p.getByRole("button", { name: "Create vault / unlock" }).click();
    await p.locator(".messenger").waitFor();
    if (
      (await p.locator(".chat-sidebar").isVisible()) &&
      (await p.locator("nav .selected").count())
    )
      await p.locator("nav .selected").click();
  }
  async function details(p) {
    await p.getByRole("button", { name: "Chat menu", exact: true }).click();
    await p.getByRole("dialog", { name: "Chat details" }).waitFor();
  }
  async function close(p) {
    await p.getByRole("button", { name: "Close dialog" }).click();
    await p.getByRole("dialog").waitFor({ state: "hidden" });
  }
  async function fingerprint(p) {
    await details(p);
    const result = await p.getByTestId("own-fingerprint").textContent();
    await close(p);
    return result;
  }
  async function create(p, title) {
    if (
      !(await p
        .getByRole("button", { name: "New chat", exact: true })
        .isVisible())
    )
      await p.getByRole("button", { name: "Back to chats" }).click();
    await p.getByRole("button", { name: "New chat", exact: true }).click();
    await p.getByRole("textbox", { name: "Chat name" }).fill(title);
    await p.getByRole("button", { name: "Create chat", exact: true }).click();
    await p.getByRole("dialog").waitFor({ state: "hidden" });
    await expect(p.locator(".conversation-heading h1")).toHaveText(title);
    await expect(
      p.getByRole("textbox", { name: "Message", exact: true }),
    ).toBeEnabled();
  }
  async function rotate(p, epoch) {
    await details(p);
    await p.getByRole("button", { name: /^Rotate key/ }).click();
    await p
      .getByText("Epoch " + epoch, { exact: true })
      .waitFor({ timeout: 15000 });
    await close(p);
  }
  async function fit(p) {
    await p.waitForTimeout(100);
    const rect = await p.locator(".composer").boundingBox(),
      v = p.viewportSize();
    assert.ok(
      rect && rect.y >= 0 && rect.y + rect.height <= v.height + 1,
      "composer must fit the viewport",
    );
    assert.equal(
      await p.evaluate(() => document.documentElement.scrollWidth > innerWidth),
      false,
      "no horizontal page overflow",
    );
    assert.equal(
      await p.evaluate(
        () => document.documentElement.scrollHeight > innerHeight,
      ),
      false,
      "only the history should scroll",
    );
  }
  await a.goto(origin);
  await unlock(a);
  if (app) assert.equal(await app.db.models.account.count(), 0);
  await create(a, "Weekend plans");
  const firstRoomAccount = await fingerprint(a),
    firstAvatar = await a
      .locator(".conversation-header > .avatar")
      .evaluate((el) => el.outerHTML);
  await details(a);
  await a.getByRole("button", { name: /^Invite/ }).click();
  const link = await a
    .getByRole("textbox", { name: "Invitation link" })
    .inputValue();
  await close(a);
  await b.goto(link);
  await unlock(b);
  if (app) assert.equal(await app.db.models.account.count(), 1);
  await b.getByRole("button", { name: "Join by link", exact: true }).click();
  const pending = b.waitForResponse(
    async (response) =>
      response.request().method() === "GET" &&
      response.url().includes("/api/rooms/") &&
      (await response.json()).admissionPending === true,
    { timeout: 15000 },
  );
  await b.getByRole("button", { name: "Join chat", exact: true }).click();
  await pending;
  await expect(
    b.getByRole("textbox", { name: "Message", exact: true }),
  ).toBeDisabled();
  a.on("dialog", (d) => d.accept());
  await a
    .getByRole("button", { name: "Review", exact: true })
    .waitFor({ timeout: 15000 });
  await details(a);
  await a
    .getByRole("button", { name: "Verify fingerprint and share key" })
    .click();
  await expect(
    a.getByRole("button", { name: "Verify fingerprint and share key" }),
  ).toHaveCount(0);
  await close(a);
  await expect(
    b.getByRole("textbox", { name: "Message", exact: true }),
  ).toBeEnabled({ timeout: 15000 });
  await details(b);
  await b.getByRole("button", { name: /^Rename chat/ }).click();
  await b.getByRole("textbox", { name: "Chat name" }).fill("Weekend plans");
  await b.getByRole("button", { name: "Save name" }).click();
  await b.getByRole("dialog").waitFor({ state: "hidden" });
  await a
    .getByRole("textbox", { name: "Message", exact: true })
    .fill("Hello, E2E");
  await a.getByRole("button", { name: "Send", exact: true }).click();
  await b
    .locator(".bubble p")
    .getByText("Hello, E2E", { exact: true })
    .waitFor({ timeout: 15000 });
  await b
    .getByRole("textbox", { name: "Message", exact: true })
    .fill("Reply received");
  await b.getByRole("textbox", { name: "Message", exact: true }).press("Enter");
  await a
    .locator(".bubble p")
    .getByText("Reply received", { exact: true })
    .waitFor({ timeout: 15000 });
  await a.locator("input[type=file]").setInputFiles({
    name: "secret.txt",
    mimeType: "text/plain",
    buffer: Buffer.from("encrypted attachment"),
  });
  await b
    .getByRole("button", { name: "Download secret.txt" })
    .waitFor({ timeout: 15000 });
  const download = b.waitForEvent("download");
  await b.getByRole("button", { name: "Download secret.txt" }).click();
  assert.equal((await download).suggestedFilename(), "secret.txt");
  await fit(a);
  await a.screenshot({ path: "/tmp/farchat-desktop.png", fullPage: true });
  await b.setViewportSize({ width: 390, height: 844 });
  await fit(b);
  await b.screenshot({ path: "/tmp/farchat-mobile.png", fullPage: true });
  await b.getByRole("button", { name: "Back to chats" }).click();
  await b.locator(".chat-sidebar").waitFor();
  await b.screenshot({ path: "/tmp/farchat-chats.png", fullPage: true });
  await b
    .getByRole("button", { name: "Open Weekend plans", exact: true })
    .click();
  await fit(b);
  await b.reload();
  await unlock(b);
  await b
    .locator(".bubble p")
    .getByText("Hello, E2E", { exact: true })
    .waitFor({ timeout: 15000 });
  await expect(b.locator(".conversation-heading h1")).toHaveText(
    "Weekend plans",
  );
  await bob.setOffline(true);
  await rotate(a, 2);
  await rotate(a, 3);
  await bob.setOffline(false);
  await b
    .locator(".bubble p")
    .getByText("Hello, E2E", { exact: true })
    .waitFor({ state: "detached" });
  await details(b);
  await b.getByText("Epoch 3", { exact: true }).waitFor({ timeout: 15000 });
  await close(b);
  await a
    .getByRole("textbox", { name: "Message", exact: true })
    .fill("New epoch");
  await a.getByRole("button", { name: "Send", exact: true }).click();
  await b
    .locator(".bubble p")
    .getByText("New epoch", { exact: true })
    .waitFor({ timeout: 15000 });
  await b.evaluate(() => navigator.serviceWorker.ready.then(() => true));
  await b.reload();
  await bob.setOffline(true);
  await b.reload();
  await b.getByRole("button", { name: "Create vault / unlock" }).waitFor();
  await bob.setOffline(false);
  await unlock(b);
  await b
    .locator(".bubble p")
    .getByText("New epoch", { exact: true })
    .waitFor({ timeout: 15000 });
  const revokedAccount = await fingerprint(b);
  await bob.setOffline(true);
  a.removeAllListeners("dialog");
  a.once("dialog", (d) => d.accept(revokedAccount));
  await rotate(a, 4);
  await bob.setOffline(false);
  await b
    .getByRole("alert")
    .filter({ hasText: "Access revoked: key rotation, epoch 4" })
    .waitFor({ timeout: 15000 });
  assert.equal(
    await b.getByRole("textbox", { name: "Message", exact: true }).count(),
    0,
  );
  const vault = await b.evaluate(
    () =>
      new Promise((resolve, reject) => {
        const r = indexedDB.open("farchat", 1);
        r.onsuccess = () => {
          const db = r.result,
            q = db.transaction("vault").objectStore("vault").get("identity");
          q.onsuccess = () => {
            resolve(q.result);
            db.close();
          };
          q.onerror = () => reject(q.error);
        };
        r.onerror = () => reject(r.error);
      }),
  );
  const vaultKey = await C.passwordKey(
    "long test password 123",
    C.unb64(vault.salt),
  );
  assert.deepEqual(
    (await C.decrypt(vaultKey, vault.box, { vault: 1 })).state.rooms,
    {},
  );
  await b.reload();
  await unlock(b);
  await b.getByText("Start a conversation", { exact: true }).waitFor();
  await create(a, "Design notes");
  const secondRoomAccount = await fingerprint(a);
  assert.notEqual(secondRoomAccount, firstRoomAccount);
  if (app) assert.equal(await app.db.models.credentialScope.count(), 3);
  const accountCount = app ? await app.db.models.account.count() : null;
  await a
    .getByRole("textbox", { name: "Message", exact: true })
    .fill("Unsent design draft");
  await a
    .getByRole("button", { name: "Open Weekend plans", exact: true })
    .click();
  await expect(
    a.getByRole("textbox", { name: "Message", exact: true }),
  ).toHaveValue("");
  await a
    .getByRole("button", { name: "Open Design notes", exact: true })
    .click();
  await expect(
    a.getByRole("textbox", { name: "Message", exact: true }),
  ).toHaveValue("Unsent design draft");
  await a.reload();
  await unlock(a);
  await a
    .getByRole("button", { name: "Open Design notes", exact: true })
    .click();
  assert.equal(await fingerprint(a), secondRoomAccount);
  if (app) assert.equal(await app.db.models.account.count(), accountCount);
  await a
    .getByRole("button", { name: "Open Weekend plans", exact: true })
    .click();
  assert.equal(
    await a
      .locator(".conversation-header > .avatar")
      .evaluate((el) => el.outerHTML),
    firstAvatar,
  );
  await a.setViewportSize({ width: 390, height: 360 });
  await a.getByRole("button", { name: "Back to chats" }).click();
  await a.locator(".chat-sidebar").waitFor();
  assert.equal(
    await a
      .locator(".chat-list")
      .evaluate((el) => el.scrollHeight > el.clientHeight),
    true,
    "chat list scrolls independently in short viewports",
  );
  await a.getByRole("textbox", { name: "Search chats" }).fill("Design");
  await expect(a.locator(".chat-row")).toHaveCount(1);
  await a
    .getByRole("button", { name: "Open Design notes", exact: true })
    .click();
  const long = Array.from({ length: 25 }, (_, i) => "Line " + (i + 1)).join(
    "\n",
  );
  await a.getByRole("textbox", { name: "Message", exact: true }).fill(long);
  await a.setViewportSize({ width: 390, height: 230 });
  await fit(a); // A multiline draft must not push the input under a mobile keyboard.
  await a.getByRole("button", { name: "Send", exact: true }).click();
  await a.locator(".bubble p").getByText(long, { exact: true }).waitFor();
  await fit(a);
  assert.equal(
    await a
      .locator(".messages")
      .evaluate((el) => el.scrollHeight > el.clientHeight),
    true,
    "long history scrolls without pushing out the composer",
  );
  await a.setViewportSize({ width: 390, height: 844 });
  await fit(a);
  assert.equal(
    outgoing.some(
      (body) => body.includes("Weekend plans") || body.includes("Design notes"),
    ),
    false,
    "chat names must stay out of API requests",
  );
  assert.deepEqual(errors, []);
  console.log(
    "PASS: E2E chat, attachments, offline rotations/revocation, local titles, stable avatars, mobile navigation, independent scrolling, pinned composer, drafts and isolated room identities",
  );
} finally {
  await browser.close();
  if (server) await new Promise((r) => server.close(r));
  if (app) await app.db.close();
}
