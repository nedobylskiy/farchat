import { chromium } from "@playwright/test";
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
    b = await bob.newPage();
  const errors = [];
  for (const page of [a, b])
    page.on("pageerror", (e) => errors.push(e.message));
  async function unlock(p) {
    await p.locator("input[type=password]").fill("long test password 123");
    await p.getByRole("button", { name: "Create vault / unlock" }).click();
    await p.getByRole("button", { name: "＋ New chat" }).waitFor();
  }
  await a.goto(origin);
  await unlock(a);
  if (app) assert.equal(await app.db.models.account.count(), 0); // Unlocking is local only.
  await a.getByRole("button", { name: "＋ New chat" }).click();
  await a.getByText("Key received", { exact: false }).waitFor();
  const firstRoomAccount = await a.locator("aside > code").textContent();
  await a.getByRole("button", { name: "Invite", exact: true }).click();
  const link = await a.locator("textarea").inputValue();
  await b.goto(link);
  await unlock(b);
  if (app) assert.equal(await app.db.models.account.count(), 1);
  await b.getByRole("button", { name: "Join by link" }).click();
  await b.waitForResponse(
    async (response) =>
      response.request().method() === "GET" &&
      response.url().includes("/api/rooms/") &&
      (await response.json()).admissionPending === true,
    { timeout: 15000 },
  );
  a.on("dialog", (d) => d.accept());
  await a
    .getByRole("button", { name: "Verify fingerprint and share key" })
    .click({ timeout: 15000 });
  await b
    .getByText("Key received", { exact: false })
    .waitFor({ timeout: 15000 });
  await a
    .getByRole("textbox", { name: "Message", exact: true })
    .fill("Hello, E2E");
  await a.getByRole("button", { name: "Send" }).click();
  await b.getByText("Hello, E2E", { exact: true }).waitFor({ timeout: 15000 });
  await b
    .getByRole("textbox", { name: "Message", exact: true })
    .fill("Reply received");
  await b.getByRole("button", { name: "Send" }).click();
  await a
    .getByText("Reply received", { exact: true })
    .waitFor({ timeout: 15000 });
  await a.locator("input[type=file]").setInputFiles({
    name: "secret.txt",
    mimeType: "text/plain",
    buffer: Buffer.from("encrypted attachment"),
  });
  await b
    .getByRole("button", { name: "↓ secret.txt" })
    .waitFor({ timeout: 15000 });
  const downloadEvent = b.waitForEvent("download");
  await b.getByRole("button", { name: "↓ secret.txt" }).click();
  assert.equal((await downloadEvent).suggestedFilename(), "secret.txt");
  await a.screenshot({ path: "/tmp/farchat-desktop.png", fullPage: true });
  await b.setViewportSize({ width: 390, height: 844 });
  await b.screenshot({ path: "/tmp/farchat-mobile.png", fullPage: true });
  await b.reload();
  await unlock(b);
  await b.getByText("Hello, E2E", { exact: true }).waitFor({ timeout: 15000 });
  await bob.setOffline(true);
  await a.getByRole("button", { name: "Rotate key" }).click();
  await a.getByText("Epoch 2", { exact: false }).waitFor({ timeout: 15000 });
  await a.getByRole("button", { name: "Rotate key" }).click();
  await a.getByText("Epoch 3", { exact: false }).waitFor({ timeout: 15000 });
  await bob.setOffline(false);
  await b.getByText("Epoch 3", { exact: false }).waitFor({ timeout: 15000 });
  await b
    .getByText("Hello, E2E", { exact: true })
    .waitFor({ state: "detached" });
  await a
    .getByRole("textbox", { name: "Message", exact: true })
    .fill("New epoch");
  await a.getByRole("button", { name: "Send" }).click();
  await b.getByText("New epoch", { exact: true }).waitFor({ timeout: 15000 });
  await b.evaluate(() => navigator.serviceWorker.ready.then(() => true));
  await b.reload();
  await bob.setOffline(true);
  await b.reload();
  await b.getByRole("button", { name: "Create vault / unlock" }).waitFor();
  await bob.setOffline(false);
  await unlock(b);
  await b.getByText("New epoch", { exact: true }).waitFor({ timeout: 15000 });
  const revokedAccount = await b.locator("aside > code").textContent();
  await bob.setOffline(true);
  a.removeAllListeners("dialog");
  a.once("dialog", (d) => d.accept(revokedAccount));
  await a.getByRole("button", { name: "Rotate key" }).click();
  await a.getByText("Epoch 4", { exact: false }).waitFor({ timeout: 15000 });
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
          const db = r.result;
          const q = db
            .transaction("vault")
            .objectStore("vault")
            .get("identity");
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
  await a.getByRole("button", { name: "＋ New chat" }).click();
  await a.getByText("Key received", { exact: false }).waitFor();
  await a.waitForFunction((previous) => {
    const value = document.querySelector("aside > code")?.textContent;
    return value && value !== previous;
  }, firstRoomAccount);
  const secondRoomAccount = await a.locator("aside > code").textContent();
  assert.notEqual(secondRoomAccount, firstRoomAccount);
  if (app) assert.equal(await app.db.models.credentialScope.count(), 3);
  const nav = await a.locator("nav button.selected").textContent();
  const accountCount = app ? await app.db.models.account.count() : null;
  await a.reload();
  await unlock(a);
  await a.locator("nav button").filter({ hasText: nav.trim() }).click();
  await a.waitForFunction(
    (expected) =>
      document.querySelector("aside > code")?.textContent === expected,
    secondRoomAccount,
  );
  if (app) assert.equal(await app.db.models.account.count(), accountCount);
  assert.deepEqual(errors, []);
  console.log(
    "PASS: two browser identities, invite, approval, bidirectional E2E, reload, rotation, attachment download, mobile layout, offline PWA shell, missed rotations, delayed revocation, durable local erasure, independent room identities",
  );
} finally {
  await browser.close();
  if (server) await new Promise((r) => server.close(r));
  if (app) await app.db.close();
}
