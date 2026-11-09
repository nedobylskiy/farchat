import { chromium } from "@playwright/test";
import { createApp } from "../server/app.js";
import { once } from "node:events";
import assert from "node:assert/strict";
import * as C from "../shared/crypto.js";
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
  const origin = "http://127.0.0.1:" + server.address().port;
  const alice = await browser.newContext(),
    bob = await browser.newContext();
  const a = await alice.newPage(),
    b = await bob.newPage();
  const errors = [];
  for (const page of [a, b])
    page.on("pageerror", (e) => errors.push(e.message));
  async function unlock(p) {
    await p.locator("input[type=password]").fill("long test password 123");
    await p
      .getByRole("button", { name: "Создать аккаунт / разблокировать" })
      .click();
    await p.getByRole("button", { name: "＋ Новый чат" }).waitFor();
  }
  await a.goto(origin);
  await unlock(a);
  await a.getByRole("button", { name: "＋ Новый чат" }).click();
  await a.getByText("Ключ получен", { exact: false }).waitFor();
  await a.getByRole("button", { name: "Пригласить", exact: true }).click();
  const link = await a.locator("textarea").inputValue();
  await b.goto(link);
  await unlock(b);
  await b.getByRole("button", { name: "Войти по ссылке" }).click();
  a.on("dialog", (d) => d.accept());
  await a
    .getByRole("button", { name: "Сверить отпечаток и выдать ключ" })
    .click({ timeout: 15000 });
  await b
    .getByText("Ключ получен", { exact: false })
    .waitFor({ timeout: 15000 });
  await a
    .getByRole("textbox", { name: "Сообщение", exact: true })
    .fill("Привет, E2E");
  await a.getByRole("button", { name: "Отправить" }).click();
  await b.getByText("Привет, E2E", { exact: true }).waitFor({ timeout: 15000 });
  await b
    .getByRole("textbox", { name: "Сообщение", exact: true })
    .fill("Ответ получен");
  await b.getByRole("button", { name: "Отправить" }).click();
  await a
    .getByText("Ответ получен", { exact: true })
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
  await b.getByText("Привет, E2E", { exact: true }).waitFor({ timeout: 15000 });
  await bob.setOffline(true);
  await a.getByRole("button", { name: "Ротация ключа" }).click();
  await a.getByText("Эпоха 2", { exact: false }).waitFor({ timeout: 15000 });
  await a.getByRole("button", { name: "Ротация ключа" }).click();
  await a.getByText("Эпоха 3", { exact: false }).waitFor({ timeout: 15000 });
  await bob.setOffline(false);
  await b.getByText("Эпоха 3", { exact: false }).waitFor({ timeout: 15000 });
  await b
    .getByText("Привет, E2E", { exact: true })
    .waitFor({ state: "detached" });
  await a
    .getByRole("textbox", { name: "Сообщение", exact: true })
    .fill("Новая эпоха");
  await a.getByRole("button", { name: "Отправить" }).click();
  await b.getByText("Новая эпоха", { exact: true }).waitFor({ timeout: 15000 });
  await b.evaluate(() => navigator.serviceWorker.ready.then(() => true));
  await b.reload();
  await bob.setOffline(true);
  await b.reload();
  await b
    .getByRole("button", { name: "Создать аккаунт / разблокировать" })
    .waitFor();
  await bob.setOffline(false);
  await unlock(b);
  await b.getByText("Новая эпоха", { exact: true }).waitFor({ timeout: 15000 });
  const revokedAccount = await b.locator("aside > code").textContent();
  await bob.setOffline(true);
  a.removeAllListeners("dialog");
  a.once("dialog", (d) => d.accept(revokedAccount));
  await a.getByRole("button", { name: "Ротация ключа" }).click();
  await a.getByText("Эпоха 4", { exact: false }).waitFor({ timeout: 15000 });
  await bob.setOffline(false);
  await b
    .getByRole("alert")
    .filter({ hasText: "Доступ отозван: ротация ключа, эпоха 4" })
    .waitFor({ timeout: 15000 });
  assert.equal(
    await b.getByRole("textbox", { name: "Сообщение", exact: true }).count(),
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
  await b.getByText("Начните новый разговор", { exact: true }).waitFor();
  assert.deepEqual(errors, []);
  console.log(
    "PASS: two browser identities, invite, approval, bidirectional E2E, reload, rotation, attachment download, mobile layout, offline PWA shell, missed rotations, delayed revocation, durable local erasure",
  );
} finally {
  await browser.close();
  await new Promise((r) => server.close(r));
  await app.db.close();
}
