import { chromium, expect } from "@playwright/test";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import assert from "node:assert/strict";
import { createApp } from "../server/app.js";
const external = process.env.BROWSER_BASE_URL;
const app = external ? null : await createApp({ storage: ":memory:" });
const server = app?.listen(0, "127.0.0.1");
if (server) await once(server, "listening");
const origin = (
  external || "http://127.0.0.1:" + server.address().port
).replace("127.0.0.1", "localhost");
const browser = await chromium.launch({
  headless: true,
  ...(process.env.CHROMIUM_PATH
    ? { executablePath: process.env.CHROMIUM_PATH }
    : {}),
});
try {
  const context = await browser.newContext(),
    page = await context.newPage(),
    errors = [],
    requests = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("request", (request) => {
    if (request.url().includes("/api/"))
      requests.push(request.postData() || "");
  });
  const cdp = await context.newCDPSession(page);
  await cdp.send("WebAuthn.enable");
  const options = {
    protocol: "ctap2",
    ctap2Version: "ctap2_1",
    transport: "internal",
    hasResidentKey: true,
    hasUserVerification: true,
    isUserVerified: true,
    automaticPresenceSimulation: true,
    hasPrf: true,
  };
  let authenticator = (
    await cdp.send("WebAuthn.addVirtualAuthenticator", { options })
  ).authenticatorId;
  const password = "a strong device password 123";
  async function loginPassword() {
    await page.locator("input[type=password]").fill(password);
    await page.locator(".auth-submit").click();
    await page.locator(".messenger").waitFor();
  }
  async function lock() {
    await page.getByRole("button", { name: "Lock", exact: true }).click();
    await page.locator(".auth-shell").waitFor();
  }
  async function deviceLogin() {
    await page
      .getByRole("button", {
        name: "Unlock with Face ID / device",
        exact: true,
      })
      .click();
    await page.locator(".messenger").waitFor();
    await expect(page.locator(".account-backup")).toHaveCount(0);
  }
  async function settings() {
    await page
      .getByRole("button", { name: "Device unlock", exact: true })
      .click();
  }
  async function close() {
    await page
      .getByRole("button", { name: "Close dialog", exact: true })
      .click();
  }
  async function stored() {
    return page.evaluate(
      () =>
        new Promise((resolve, reject) => {
          const request = indexedDB.open("farchat", 1);
          request.onerror = () => reject(request.error);
          request.onsuccess = () => {
            const db = request.result,
              transaction = db.transaction("vault"),
              store = transaction.objectStore("vault");
            const identity = store.get("identity"),
              device = store.get("device-unlock");
            transaction.oncomplete = () => {
              resolve({ identity: identity.result, device: device.result });
              db.close();
            };
          };
        }),
    );
  }
  await page.goto(origin);
  await page.locator("input[type=password]").fill(password);
  await page.locator(".auth-submit").click();
  await page.locator(".account-backup").waitFor();
  await page
    .getByRole("button", {
      name: "Enable Face ID / device unlock",
      exact: true,
    })
    .click();
  await expect(
    page.getByRole("button", { name: "Device unlock enabled", exact: true }),
  ).toBeVisible({ timeout: 15000 });
  let snapshot = await stored();
  assert.equal(snapshot.device.v, 1);
  assert.equal(snapshot.device.salt, snapshot.identity.salt);
  assert.equal(JSON.stringify(snapshot).includes(password), false);
  assert.equal(
    requests.length,
    0,
    "passkey enrollment must not contact the chat API",
  );
  let download = page.waitForEvent("download");
  await page
    .getByRole("button", { name: "Download encrypted account", exact: true })
    .click();
  const initialFile = JSON.parse(
    await readFile(await (await download).path(), "utf8"),
  );
  assert.deepEqual(Object.keys(initialFile.vault).sort(), ["box", "salt"]);
  assert.equal(
    JSON.stringify(initialFile).includes(snapshot.device.credential),
    false,
  );
  await page
    .getByRole("button", { name: "Continue to chats", exact: true })
    .click();
  await page.getByRole("button", { name: "New chat", exact: true }).click();
  await page
    .getByRole("textbox", { name: "Chat name", exact: true })
    .fill("Passkey room");
  await page.getByRole("button", { name: "Create chat", exact: true }).click();
  await page.getByRole("dialog").waitFor({ state: "hidden" });
  await lock();
  await expect(page.locator("input[type=password]")).toHaveValue("");
  await deviceLogin();
  await expect(
    page.getByRole("button", { name: "Open Passkey room", exact: true }),
  ).toHaveCount(1);
  // Cancellation preserves the vault and allows password fallback.
  await lock();
  await page.evaluate(() => {
    window.__credentialsGet = navigator.credentials.get.bind(
      navigator.credentials,
    );
    navigator.credentials.get = async () => {
      throw new DOMException("Synthetic cancellation", "NotAllowedError");
    };
  });
  const before = await stored();
  await page
    .getByRole("button", { name: "Unlock with Face ID / device", exact: true })
    .click();
  await expect(page.getByRole("alert")).toContainText("cancelled");
  assert.deepEqual(await stored(), before);
  await page.evaluate(
    () => (navigator.credentials.get = window.__credentialsGet),
  );
  await loginPassword();
  // A PRF result without verified user presence is never accepted.
  await lock();
  await page.evaluate(() => {
    const get = navigator.credentials.get.bind(navigator.credentials);
    navigator.credentials.get = async (options) => {
      const credential = await get(options),
        auth = new Uint8Array(credential.response.authenticatorData.slice(0));
      auth[32] &= ~4;
      return {
        rawId: credential.rawId,
        response: {
          clientDataJSON: credential.response.clientDataJSON,
          authenticatorData: auth.buffer,
        },
        getClientExtensionResults: () => credential.getClientExtensionResults(),
      };
    };
  });
  await page
    .getByRole("button", { name: "Unlock with Face ID / device", exact: true })
    .click();
  await expect(page.getByRole("alert")).toContainText("verification failed");
  await page.reload();
  await deviceLogin();
  await settings();
  await page
    .getByRole("button", { name: "Disable device unlock", exact: true })
    .click();
  await expect(
    page.getByRole("button", {
      name: "Enable Face ID / device unlock",
      exact: true,
    }),
  ).toBeVisible();
  assert.equal((await stored()).device, undefined);
  await page
    .getByRole("button", {
      name: "Enable Face ID / device unlock",
      exact: true,
    })
    .click();
  await page
    .getByRole("button", { name: "Disable device unlock", exact: true })
    .waitFor();
  await close();
  // Backups exclude the wrapper; replacing a vault removes its device binding.
  await page
    .getByRole("button", { name: "Download account", exact: true })
    .click();
  download = page.waitForEvent("download");
  await page
    .getByRole("button", { name: "Download encrypted account", exact: true })
    .click();
  const file = await readFile(await (await download).path());
  await page
    .getByRole("button", { name: "Continue to chats", exact: true })
    .click();
  await lock();
  await page
    .getByLabel("Account file", { exact: true })
    .setInputFiles({
      name: "account.json",
      mimeType: "application/json",
      buffer: file,
    });
  await page.locator(".account-replace input").check();
  await loginPassword();
  assert.equal((await stored()).device, undefined);
  await lock();
  await expect(page.locator(".auth-device")).toHaveCount(0);
  await loginPassword();
  await settings();
  await page
    .getByRole("button", {
      name: "Enable Face ID / device unlock",
      exact: true,
    })
    .click();
  await page
    .getByRole("button", { name: "Disable device unlock", exact: true })
    .waitFor();
  await close();
  await lock();
  await page
    .getByRole("button", {
      name: "Forgot password? Reset this device",
      exact: true,
    })
    .click();
  await page
    .getByRole("button", { name: "Delete local account", exact: true })
    .click();
  await expect(page.locator(".auth-submit")).toHaveText(
    "Create vault / unlock",
  );
  assert.deepEqual(await stored(), { identity: undefined, device: undefined });
  await expect(page.locator(".auth-device")).toHaveCount(0);
  // A platform authenticator without PRF never gets a weaker encryption fallback.
  await cdp.send("WebAuthn.removeVirtualAuthenticator", {
    authenticatorId: authenticator,
  });
  authenticator = (
    await cdp.send("WebAuthn.addVirtualAuthenticator", {
      options: { ...options, hasPrf: false },
    })
  ).authenticatorId;
  await page.locator("input[type=password]").fill(password);
  await page.locator(".auth-submit").click();
  await page.locator(".account-backup").waitFor();
  await page
    .getByRole("button", {
      name: "Enable Face ID / device unlock",
      exact: true,
    })
    .click();
  await expect(page.getByRole("alert")).toContainText("PRF is unavailable", {
    timeout: 15000,
  });
  assert.equal((await stored()).device, undefined);
  assert.deepEqual(errors, []);
  console.log(
    "PASS: real WebAuthn PRF enrollment and passwordless local decryption, cancellation, UV enforcement, password fallback, backup exclusion, disable, import/reset cleanup and unsupported authenticators",
  );
} finally {
  await browser.close();
  if (server) await new Promise((resolve) => server.close(resolve));
  if (app) await app.db.close();
}
