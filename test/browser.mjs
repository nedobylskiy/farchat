import { chromium, expect } from "@playwright/test";
import { createApp } from "../server/app.js";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import assert from "node:assert/strict";
import * as C from "../shared/crypto.js";
const externalOrigin = process.env.BROWSER_BASE_URL;
const app = externalOrigin ? null : await createApp({ storage: ":memory:" });
const server = app?.listen(0, "127.0.0.1");
if (server) await once(server, "listening");
const browser = await chromium.launch({
  headless: true,
  args: [
    "--use-fake-ui-for-media-stream",
    "--use-fake-device-for-media-stream",
  ],
  ...(process.env.CHROMIUM_PATH
    ? { executablePath: process.env.CHROMIUM_PATH }
    : {}),
});
try {
  const origin = externalOrigin || "http://127.0.0.1:" + server.address().port;
  const alice = await browser.newContext({ permissions: ["microphone"] }),
    bob = await browser.newContext({ permissions: ["microphone"] });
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
  async function backup(p) {
    await p.locator(".account-backup").waitFor();
    const download = p.waitForEvent("download");
    await p
      .getByRole("button", { name: "Download encrypted account", exact: true })
      .click();
    const file = await download;
    await p
      .getByRole("button", { name: "Continue to chats", exact: true })
      .click();
    await p.locator(".account-backup").waitFor({ state: "hidden" });
    return file;
  }
  async function unlock(p) {
    await p.locator("input[type=password]").fill("long test password 123");
    const hasLocalAccount = (await p.locator(".auth-reset").count()) > 0;
    await p.locator(".auth-submit").click();
    if (!hasLocalAccount) await backup(p);
    await p.locator(".messenger").waitFor();
    await expect(p.locator(".account-backup")).toHaveCount(0);
    await p.waitForFunction(
      () => document.querySelector(".new-chat-button")?.disabled === false,
    );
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
    await expect(p.locator(".account-backup")).toHaveCount(0);
    await expect(p.locator(".conversation-heading h1")).toHaveText(title);
    await expect(
      p.getByRole("textbox", { name: "Message", exact: true }),
    ).toBeEnabled();
  }
  async function rotate(p, epoch, excluded = []) {
    await details(p);
    await p.getByRole("button", { name: /^Rotate key/ }).click();
    const window = p.getByRole("dialog", { name: "Rotate key", exact: true });
    await window.waitFor();
    await expect(window.getByRole("checkbox").first()).toBeChecked();
    await expect(window.locator("input[type=checkbox]:disabled")).toBeChecked();
    for (const account of excluded)
      await window.locator(`label[data-member="${account}"] input`).uncheck();
    await p.screenshot({ path: "/tmp/farchat-rotation.png", fullPage: true });
    await window
      .getByRole("button", { name: "Rotate and clear history", exact: true })
      .click();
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
  await expect(a.locator('link[rel="icon"]')).toHaveAttribute(
    "href",
    "/favicon-32.png",
  );
  const manifest = await (
    await a.request.get(origin + "/manifest.webmanifest")
  ).json();
  assert.ok(
    manifest.icons.some(
      (icon) => icon.sizes === "512x512" && icon.src === "/icon.png",
    ),
  );
  assert.ok(manifest.icons.some((icon) => icon.purpose === "maskable"));
  for (const icon of manifest.icons) {
    const response = await a.request.get(origin + icon.src);
    assert.equal(response.status(), 200);
    assert.match(response.headers()["content-type"], /image\/png/);
  }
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
  assert.ok(
    link.length < 120,
    "short links should fit in a normal messenger message",
  );
  const token = new URL(link).hash.slice(3);
  assert.match(token, /^[A-Za-z0-9_-]{43}$/);
  const lookup = await a.request.post(origin + "/api/invitations/resolve", {
    data: { token },
  });
  assert.equal(lookup.status(), 200);
  const fullTicket = (await lookup.json()).ticket;
  const legacyLink =
    origin +
    "/#invite=" +
    encodeURIComponent(C.b64(C.enc.encode(JSON.stringify(fullTicket))));
  const invitationData = fullTicket.data;
  assert.ok(
    invitationData.expires - Date.now() > 6 * 24 * 60 * 60 * 1000,
    "new UI invitations last seven days",
  );
  await b.goto(link);
  await b.reload(); // Invitation must survive a refresh while the vault is locked.
  assert.equal(new URL(b.url()).hash, "");
  const pending = b.waitForResponse(
    async (response) =>
      response.request().method() === "GET" &&
      response.url().includes("/api/rooms/") &&
      (await response.json()).admissionPending === true,
    { timeout: 15000 },
  );
  await unlock(b);
  await pending;
  if (app) assert.equal(await app.db.models.account.count(), 2);
  assert.equal(
    await b.evaluate(() => history.state?.pendingInvite || null),
    null,
  );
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
  await expect(b.locator(".conversation-heading h1")).toHaveText(
    "Weekend plans",
  );
  await details(b);
  await b.getByRole("button", { name: /^Rename chat/ }).click();
  await b.getByRole("textbox", { name: "Chat name" }).fill("Shared weekend");
  await b.getByRole("button", { name: "Save name", exact: true }).click();
  for (const page of [a, b])
    await expect(page.locator(".conversation-heading h1")).toHaveText(
      "Shared weekend",
      { timeout: 15000 },
    );
  await details(a);
  await a.getByRole("button", { name: /^Rename chat/ }).click();
  await a.getByRole("textbox", { name: "Chat name" }).fill("Weekend plans");
  await a.getByRole("button", { name: "Save name", exact: true }).click();
  for (const page of [a, b])
    await expect(page.locator(".conversation-heading h1")).toHaveText(
      "Weekend plans",
      { timeout: 15000 },
    );
  await details(a);
  await a.getByRole("button", { name: /^About me/ }).click();
  const profileWindow = a.getByRole("dialog", {
    name: "About me",
    exact: true,
  });
  await profileWindow.waitFor();
  const generated = await profileWindow
    .getByRole("textbox", { name: "Nickname", exact: true })
    .inputValue();
  assert.match(generated, /^[A-Z][a-z]+ [A-Z][a-z]+$/);
  await profileWindow
    .getByRole("textbox", { name: "Nickname", exact: true })
    .fill("Cosmic Elephant");
  await profileWindow
    .getByRole("textbox", { name: "Description", exact: true })
    .fill("Tea, trails and quiet chats.");
  await a.screenshot({ path: "/tmp/farchat-profile.png", fullPage: true });
  await profileWindow
    .getByRole("button", { name: "Save profile", exact: true })
    .click();
  await a.getByRole("dialog", { name: "Chat details" }).waitFor();
  await close(a);
  await details(b);
  await b
    .getByText("Cosmic Elephant", { exact: true })
    .waitFor({ timeout: 15000 });
  await b
    .getByText("Tea, trails and quiet chats.", { exact: true })
    .waitFor({ timeout: 15000 });
  await close(b);
  await details(b);
  await b.getByRole("button", { name: /^Rename chat/ }).click();
  await b.getByRole("textbox", { name: "Chat name" }).fill("Weekend plans");
  await b.getByRole("button", { name: "Save name" }).click();
  await b.getByRole("dialog").waitFor({ state: "hidden" });
  const joinCountBefore = outgoing.filter((body) =>
    body.includes('"ticket"'),
  ).length;
  await b.goto(link); // Same-document hash navigation must also be handled.
  await expect(b.locator(".conversation-heading h1")).toHaveText(
    "Weekend plans",
  );
  await expect(
    b.getByRole("textbox", { name: "Message", exact: true }),
  ).toBeEnabled();
  await expect.poll(() => new URL(b.url()).hash).toBe("");
  assert.equal(
    outgoing.filter((body) => body.includes('"ticket"')).length,
    joinCountBefore,
  );
  await b.goto(legacyLink);
  await expect(
    b.getByRole("textbox", { name: "Message", exact: true }),
  ).toBeEnabled();
  await a
    .getByRole("textbox", { name: "Message", exact: true })
    .fill("Hello, E2E");
  await a.getByRole("button", { name: "Send", exact: true }).click();
  await b
    .locator(".bubble p")
    .getByText("Hello, E2E", { exact: true })
    .waitFor({ timeout: 15000 });
  await expect(
    b.locator(".message-author").filter({ hasText: "Cosmic Elephant" }),
  ).toHaveCount(1);
  const helloRow = b
    .locator(".message-row.incoming")
    .filter({ hasText: "Hello, E2E" });
  await helloRow
    .getByRole("button", { name: "Reply to message", exact: true })
    .click();
  await expect(b.getByLabel("Reply preview", { exact: true })).toContainText(
    "Hello, E2E",
  );
  await b.getByRole("button", { name: "Cancel reply", exact: true }).click();
  await expect(b.getByLabel("Reply preview", { exact: true })).toHaveCount(0);
  await helloRow
    .getByRole("button", { name: "Reply to message", exact: true })
    .click();
  await b
    .getByRole("textbox", { name: "Message", exact: true })
    .fill("Reply received");
  await b.getByRole("textbox", { name: "Message", exact: true }).press("Enter");
  await a
    .locator(".bubble p")
    .getByText("Reply received", { exact: true })
    .waitFor({ timeout: 15000 });
  await expect(b.getByLabel("Reply preview", { exact: true })).toHaveCount(0);
  const responseRow = a
    .locator(".message-row.incoming")
    .filter({ hasText: "Reply received" });
  await expect(responseRow.locator(".reply-quote")).toContainText("Hello, E2E");
  await responseRow
    .getByRole("button", { name: "View original message", exact: true })
    .click();
  await responseRow
    .getByRole("button", { name: "Reply to message", exact: true })
    .click();
  // Recording stays local until Send, and can be played, deleted and redone.
  await a.evaluate(() => {
    const getUserMedia = navigator.mediaDevices.getUserMedia.bind(
      navigator.mediaDevices,
    );
    window.__realMicrophone = getUserMedia;
    navigator.mediaDevices.getUserMedia = async () => {
      throw new DOMException("Denied for test", "NotAllowedError");
    };
    const createObjectURL = URL.createObjectURL.bind(URL);
    URL.createObjectURL = (blob) => {
      if (blob.type.startsWith("audio/")) window.__voiceBlob = blob;
      return createObjectURL(blob);
    };
  });
  await a
    .getByRole("button", { name: "Record voice message", exact: true })
    .click();
  await expect(a.getByRole("alert")).toContainText(
    "Microphone access was denied",
  );
  await a.getByRole("button", { name: "Dismiss error", exact: true }).click();
  await a.evaluate(() => {
    navigator.mediaDevices.getUserMedia = async (constraints) => {
      const stream = await window.__realMicrophone(constraints);
      window.__voiceStream = stream;
      return stream;
    };
  });
  const voiceRequests = () =>
    outgoing.filter((body) => {
      try {
        return JSON.parse(body)?.message?.context?.type === "voice";
      } catch {
        return false;
      }
    }).length;
  const voiceBefore = voiceRequests();
  await a
    .getByRole("textbox", { name: "Message", exact: true })
    .fill("Text draft kept during recording");
  async function recordVoice(page) {
    await page
      .getByRole("button", { name: "Record voice message", exact: true })
      .click();
    await page
      .getByRole("button", { name: "Stop recording", exact: true })
      .waitFor();
    await expect(
      page.getByRole("button", { name: "Send", exact: true }),
    ).toBeDisabled();
    await page.waitForTimeout(650); // Real recorder chunks from Chromium's synthetic microphone.
    await page
      .getByRole("button", { name: "Stop recording", exact: true })
      .click();
    await page.getByLabel("Voice message preview", { exact: true }).waitFor();
    await expect
      .poll(() =>
        page.evaluate(() =>
          window.__voiceStream
            .getTracks()
            .every((track) => track.readyState === "ended"),
        ),
      )
      .toBe(true);
  }
  await recordVoice(a);
  const preview = a.getByLabel("Voice message preview", { exact: true });
  await preview.evaluate(async (audio) => {
    await audio.play();
    audio.pause();
  });
  assert.equal(voiceRequests(), voiceBefore);
  await a
    .getByRole("button", { name: "Delete voice recording", exact: true })
    .click();
  await expect(preview).toHaveCount(0);
  await expect(
    a.getByRole("textbox", { name: "Message", exact: true }),
  ).toHaveValue("Text draft kept during recording");
  assert.equal(voiceRequests(), voiceBefore);
  await recordVoice(a);
  const rawVoice = await a.evaluate(async () => {
    const bytes = new Uint8Array(await window.__voiceBlob.arrayBuffer());
    return btoa(
      Array.from(bytes, (byte) => String.fromCharCode(byte)).join(""),
    );
  });
  await a.evaluate(() => {
    const original = window.fetch;
    window.fetch = async (input, init) => {
      const body = init?.body ? JSON.parse(init.body) : null;
      if (body?.message?.context?.type === "voice") {
        window.fetch = original;
        return new Response(
          JSON.stringify({ error: "Synthetic voice send failure" }),
          { status: 503, headers: { "Content-Type": "application/json" } },
        );
      }
      return original(input, init);
    };
  });
  await a.getByRole("button", { name: "Send", exact: true }).click();
  await expect(a.getByRole("alert")).toContainText(
    "Synthetic voice send failure",
  );
  await expect(
    a.getByLabel("Voice message preview", { exact: true }),
  ).toBeVisible();
  await a.getByRole("button", { name: "Send", exact: true }).click();
  await expect(
    a.getByLabel("Voice message preview", { exact: true }),
  ).toHaveCount(0);
  await expect(b.getByLabel("Voice message", { exact: true })).toHaveCount(1, {
    timeout: 15000,
  });
  await b
    .getByLabel("Voice message", { exact: true })
    .evaluate(async (audio) => {
      await audio.play();
      audio.pause();
    });
  await expect(
    b
      .locator(".message-row.incoming")
      .filter({ has: b.getByLabel("Voice message", { exact: true }) })
      .locator(".reply-quote"),
  ).toContainText("Reply received");
  await expect(a.getByLabel("Reply preview", { exact: true })).toHaveCount(0);
  assert.equal(
    outgoing.some((body) => body.includes('"replyTo"')),
    false,
    "reply metadata must be encrypted",
  );
  assert.equal(voiceRequests(), voiceBefore + 1);
  assert.equal(
    outgoing.some((body) => body.includes(rawVoice)),
    false,
    "raw audio must never be sent to the server",
  );
  await expect(
    a.getByRole("textbox", { name: "Message", exact: true }),
  ).toHaveValue("Text draft kept during recording");
  await a.getByRole("textbox", { name: "Message", exact: true }).fill("");
  await responseRow
    .getByRole("button", { name: "Reply to message", exact: true })
    .click();
  await a.locator("input[type=file]").setInputFiles({
    name: "secret.txt",
    mimeType: "text/plain",
    buffer: Buffer.from("encrypted attachment"),
  });
  await b
    .getByRole("button", { name: "Download secret.txt" })
    .waitFor({ timeout: 15000 });
  await expect(
    b
      .locator(".message-row.incoming")
      .filter({ has: b.getByRole("button", { name: "Download secret.txt" }) })
      .locator(".reply-quote"),
  ).toContainText("Reply received");
  await expect(a.getByLabel("Reply preview", { exact: true })).toHaveCount(0);
  const download = b.waitForEvent("download");
  await b.getByRole("button", { name: "Download secret.txt" }).click();
  assert.equal((await download).suggestedFilename(), "secret.txt");
  await a
    .getByRole("textbox", { name: "Message", exact: true })
    .fill("Keep my sticker draft");
  await a.getByRole("button", { name: "Choose sticker", exact: true }).click();
  const picker = a.getByRole("region", { name: "Stickers", exact: true });
  await expect(picker.locator(".sticker-grid > button")).toHaveCount(6);
  await expect
    .poll(() =>
      picker
        .locator("img")
        .evaluateAll(
          (images) =>
            images.length === 6 &&
            images.every(
              (image) =>
                image.complete &&
                image.naturalWidth > 0 &&
                image.src.startsWith("blob:"),
            ),
        ),
    )
    .toBe(true);
  await picker
    .getByRole("button", { name: "Send happy protogen sticker", exact: true })
    .click();
  await expect(picker).toHaveCount(0);
  await expect(
    a.getByRole("textbox", { name: "Message", exact: true }),
  ).toHaveValue("Keep my sticker draft");
  await a.getByRole("textbox", { name: "Message", exact: true }).fill("");
  await expect(
    b.getByAltText("Happy protogen sticker", { exact: true }),
  ).toBeVisible({ timeout: 15000 });
  assert.equal(
    outgoing.some(
      (body) =>
        body.includes("farchat-protogen-v1") || body.includes('"sticker":'),
    ),
    false,
    "sticker selection must stay inside ciphertext",
  );
  await b
    .locator(".message-row.incoming")
    .filter({ has: b.getByAltText("Happy protogen sticker", { exact: true }) })
    .getByRole("button", { name: "Reply to message", exact: true })
    .click();
  await expect(b.getByLabel("Reply preview", { exact: true })).toContainText(
    "Happy protogen",
  );
  await b.getByRole("button", { name: "Cancel reply", exact: true }).click();
  await fit(a);
  await a.screenshot({ path: "/tmp/farchat-desktop.png", fullPage: true });
  await b.setViewportSize({ width: 390, height: 844 });
  await b.getByRole("button", { name: "Choose sticker", exact: true }).click();
  await expect(
    b
      .getByRole("region", { name: "Stickers", exact: true })
      .locator(".sticker-grid > button"),
  ).toHaveCount(6);
  await fit(b);
  await b.screenshot({
    path: "/tmp/farchat-sticker-panel.png",
    fullPage: true,
  });
  await b.getByRole("button", { name: "Close stickers", exact: true }).click();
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
  await b
    .locator(".message-row.incoming")
    .filter({ hasText: "Hello, E2E" })
    .getByRole("button", { name: "Reply to message", exact: true })
    .click();
  await details(b);
  await b.getByRole("button", { name: /^Rotate key/ }).click();
  await rotate(a, 2);
  await expect(b.getByLabel("Reply preview", { exact: true })).toHaveCount(0, {
    timeout: 15000,
  });
  await b
    .getByRole("alert")
    .filter({ hasText: "Room membership or keys changed" })
    .waitFor({ timeout: 15000 });
  await expect(
    b.getByRole("button", { name: "Rotate and clear history", exact: true }),
  ).toBeDisabled();
  await b.getByRole("button", { name: "Refresh members", exact: true }).click();
  await expect(
    b.getByRole("button", { name: "Rotate and clear history", exact: true }),
  ).toBeEnabled();
  await close(b);
  await bob.setOffline(true);
  await rotate(a, 3);
  await rotate(a, 4);
  await bob.setOffline(false);
  await b
    .locator(".bubble p")
    .getByText("Hello, E2E", { exact: true })
    .waitFor({ state: "detached" });
  await details(b);
  await b.getByText("Epoch 4", { exact: true }).waitFor({ timeout: 15000 });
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
  await b.locator(".auth-submit").waitFor();
  await bob.setOffline(false);
  await unlock(b);
  await b
    .locator(".bubble p")
    .getByText("New epoch", { exact: true })
    .waitFor({ timeout: 15000 });
  const reopened = b.waitForResponse(
    (r) => r.request().method() === "GET" && r.url().includes("/api/rooms/"),
  );
  await b.goto(link);
  await reopened;
  await expect(
    b.getByRole("textbox", { name: "Message", exact: true }),
  ).toBeEnabled();
  const revokedAccount = await fingerprint(b);
  await bob.setOffline(true);
  await rotate(a, 5, [revokedAccount]);
  await bob.setOffline(false);
  await b
    .getByRole("alert")
    .filter({ hasText: "Access revoked: key rotation, epoch 5" })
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
  await details(a);
  await a.getByRole("button", { name: /^About me/ }).click();
  assert.notEqual(
    await a
      .getByRole("textbox", { name: "Nickname", exact: true })
      .inputValue(),
    "Cosmic Elephant",
  );
  await expect(
    a.getByRole("textbox", { name: "Description", exact: true }),
  ).toHaveValue("");
  await close(a);
  if (app) assert.equal(await app.db.models.credentialScope.count(), 3);
  const accountCount = app ? await app.db.models.account.count() : null;
  await a
    .getByRole("textbox", { name: "Message", exact: true })
    .fill("Unsent design draft");
  await a
    .getByRole("button", { name: "Record voice message", exact: true })
    .click();
  await a
    .getByRole("button", { name: "Stop recording", exact: true })
    .waitFor();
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
  await expect(
    a.getByLabel("Voice message draft", { exact: true }),
  ).toHaveCount(0);
  await expect
    .poll(() =>
      a.evaluate(() =>
        window.__voiceStream
          .getTracks()
          .every((track) => track.readyState === "ended"),
      ),
    )
    .toBe(true);
  await a.addInitScript(() => {
    const original = window.fetch;
    window.fetch = async (input, init) => {
      const data = init?.body ? JSON.parse(init.body) : null;
      if (data?.action === "signal") {
        window.__profileRejected = true;
        window.fetch = original;
        return new Response(
          JSON.stringify({ error: "Synthetic profile rejection" }),
          { status: 403, headers: { "Content-Type": "application/json" } },
        );
      }
      return original(input, init);
    };
  });
  await a.reload();
  await unlock(a);
  await a
    .getByRole("button", { name: "Open Weekend plans", exact: true })
    .click();
  await expect
    .poll(() => a.evaluate(() => window.__profileRejected === true), {
      timeout: 15000,
    })
    .toBe(true);
  await expect(
    a.getByRole("button", { name: "Open Weekend plans", exact: true }),
  ).toHaveCount(1);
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
  await details(a);
  await a.getByRole("button", { name: /^About me/ }).click();
  await expect(
    a.getByRole("textbox", { name: "Nickname", exact: true }),
  ).toHaveValue("Cosmic Elephant");
  await expect(
    a.getByRole("textbox", { name: "Description", exact: true }),
  ).toHaveValue("Tea, trails and quiet chats.");
  await close(a);
  if (app) {
    const stored =
      JSON.stringify(await app.db.models.event.findAll()) +
      JSON.stringify(await app.db.models.account.findAll());
    assert.equal(stored.includes("Cosmic Elephant"), false);
    assert.equal(stored.includes("Tea, trails and quiet chats."), false);
  }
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
  // A pending claim must survive a lost HTTP reply without generating another
  // private credential or spending the one-time invitation again.
  await details(a);
  await a.getByRole("button", { name: /^Invite/ }).click();
  await a
    .getByRole("textbox", {
      name: "Nickname for the invited participant (optional)",
      exact: true,
    })
    .fill("Merry Otter");
  await a
    .getByRole("button", { name: "Generate invitation", exact: true })
    .click();
  await expect(a.getByRole("textbox", { name: "Invitation link" })).toHaveValue(
    /#i=[A-Za-z0-9_-]{43}\.[A-Za-z0-9_-]{43}$/,
  );
  const secondLink = await a
    .getByRole("textbox", { name: "Invitation link" })
    .inputValue();
  await close(a);
  await b.getByRole("button", { name: "Lock", exact: true }).click();
  await b.locator(".auth-submit").waitFor();
  await b.goto(secondLink);
  await b.locator("input[type=password]").fill("wrong vault password 123");
  await b.locator(".auth-submit").click();
  await b
    .getByRole("alert")
    .filter({ hasText: "Check your password" })
    .waitFor();
  assert.equal(await b.locator(".messenger").count(), 0);
  await b.evaluate(() => {
    const original = window.fetch;
    window.fetch = async (input, init) => {
      const response = await original(input, init);
      if (typeof input === "string" && input === "/api/join" && response.ok) {
        window.__joinReplyLost = true;
        window.fetch = original;
        throw new TypeError("Synthetic lost join reply");
      }
      return response;
    };
  });
  await unlock(b);
  await expect
    .poll(() => b.evaluate(() => window.__joinReplyLost === true), {
      timeout: 15000,
    })
    .toBe(true);
  await b
    .getByRole("button", { name: "Continue joining", exact: true })
    .waitFor();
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
  await rotate(a, 2); // Invalidate the short mapping before recovering the lost reply.
  const invalidated = await a.request.post(
    origin + "/api/invitations/resolve",
    { data: { token: new URL(secondLink).hash.slice(3).split(".")[0] } },
  );
  assert.equal(invalidated.status(), 404);
  await b.reload();
  await unlock(b);
  await expect(
    b.getByRole("textbox", { name: "Message", exact: true }),
  ).toBeEnabled({ timeout: 15000 });
  await expect(b.locator(".conversation-heading h1")).toHaveText(
    "Design notes",
  );
  await details(b);
  await b.getByRole("button", { name: /^About me/ }).click();
  await expect(
    b.getByRole("textbox", { name: "Nickname", exact: true }),
  ).toHaveValue("Merry Otter");
  await close(b);
  await a
    .getByRole("textbox", { name: "Message", exact: true })
    .fill("Before departure");
  await a.getByRole("button", { name: "Send", exact: true }).click();
  await b
    .locator(".bubble p")
    .getByText("Before departure", { exact: true })
    .waitFor({ timeout: 15000 });
  assert.equal(
    await b.evaluate(() => history.state?.pendingInvite || null),
    null,
  );
  const expiredContext = await browser.newContext(),
    expiredPage = await expiredContext.newPage();
  expiredPage.on("pageerror", (e) => errors.push(e.message));
  const fake = await C.identity(),
    expiredData = {
      v: 1,
      id: C.id(),
      room: C.id(),
      issuer: await C.fingerprint(fake.pub),
      epoch: 1,
      expires: Date.now() - 1000,
    };
  const expiredTicket = {
    data: expiredData,
    pub: fake.pub,
    signature: await C.sign(fake, expiredData),
  };
  const expiredToken = (await C.fingerprint(expiredTicket))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");
  await expiredPage.addInitScript((ticket) => {
    const original = fetch;
    window.fetch = async (input, init) =>
      input === "/api/invitations/resolve"
        ? new Response(JSON.stringify({ ticket }), {
            headers: { "Content-Type": "application/json" },
          })
        : original(input, init);
  }, expiredTicket);
  await expiredPage.goto(origin + "/#i=" + expiredToken);
  await unlock(expiredPage);
  await expiredPage
    .getByRole("alert")
    .filter({ hasText: "invitation has expired" })
    .waitFor();
  assert.equal(await expiredPage.locator(".chat-row").count(), 0);
  await expiredContext.close();
  // A voluntary departure must remove membership, notify other local sessions,
  // and let a remaining member choose a fresh key before new messages flow.
  await a.evaluate(() => {
    const original = window.fetch;
    window.fetch = async (input, init) => {
      const data = init?.body ? JSON.parse(init.body) : null;
      if (data?.action === "rotate") {
        window.__renewalRejected = true;
        window.fetch = original;
        return new Response('{"error":"Synthetic membership rejection"}', {
          status: 403,
          headers: { "Content-Type": "application/json" },
        });
      }
      return original(input, init);
    };
  });
  const secondRoomId = await a
    .locator(".chat-row.selected")
    .getAttribute("data-room");
  const passive = await bob.newPage();
  passive.on("pageerror", (e) => errors.push(e.message));
  await passive.goto(origin);
  await unlock(passive);
  await expect(
    passive.getByRole("textbox", { name: "Message", exact: true }),
  ).toBeEnabled({ timeout: 15000 });
  await details(b);
  await b.getByRole("button", { name: "Leave chat", exact: true }).click();
  await b
    .getByRole("dialog", { name: "Leave chat", exact: true })
    .getByRole("button", { name: "Cancel", exact: true })
    .click();
  await expect(
    b.getByRole("textbox", { name: "Message", exact: true }),
  ).toBeEnabled();
  await details(b);
  await b.getByRole("button", { name: "Leave chat", exact: true }).click();
  await b.screenshot({
    path: "/tmp/farchat-leave.png",
    fullPage: true,
    animations: "disabled",
  });
  await b
    .getByRole("dialog", { name: "Leave chat", exact: true })
    .getByRole("button", { name: "Leave chat", exact: true })
    .click();
  await b.getByRole("dialog").waitFor({ state: "hidden" });
  await expect(b.locator(`.chat-row[data-room="${secondRoomId}"]`)).toHaveCount(
    0,
  );
  await expect(
    passive.locator(`.chat-row[data-room="${secondRoomId}"]`),
  ).toHaveCount(0, { timeout: 15000 });
  assert.equal(
    await passive
      .getByRole("textbox", { name: "Message", exact: true })
      .count(),
    0,
  );
  await passive.close();
  await a
    .locator(".bubble p")
    .getByText("Before departure", { exact: true })
    .waitFor({ state: "detached", timeout: 15000 });
  await expect
    .poll(() => a.evaluate(() => window.__renewalRejected === true))
    .toBe(true);
  await expect(a.locator(`.chat-row[data-room="${secondRoomId}"]`)).toHaveCount(
    1,
  );
  await expect(
    a.getByRole("textbox", { name: "Message", exact: true }),
  ).toBeEnabled({ timeout: 15000 });
  await details(a);
  await a.getByText("Epoch 3", { exact: true }).waitFor({ timeout: 15000 });
  await close(a);
  await a
    .getByRole("textbox", { name: "Message", exact: true })
    .fill("A fresh key after departure");
  await a.getByRole("button", { name: "Send", exact: true }).click();
  await a
    .locator(".bubble p")
    .getByText("A fresh key after departure", { exact: true })
    .waitFor();
  await details(a);
  await a.getByRole("button", { name: "Leave chat", exact: true }).click();
  await a
    .getByRole("dialog", { name: "Leave chat", exact: true })
    .getByRole("button", { name: "Leave chat", exact: true })
    .click();
  await a.getByRole("dialog").waitFor({ state: "hidden" });
  await expect(a.locator(`.chat-row[data-room="${secondRoomId}"]`)).toHaveCount(
    0,
  );
  await expect(
    a.getByRole("button", { name: "Open Weekend plans", exact: true }),
  ).toHaveCount(1);
  if (app)
    assert.equal(
      (await app.db.models.room.findByPk(secondRoomId)).destroyed,
      true,
    );
  // Forgotten-password reset must not require decrypting the old vault.
  const resetting = await browser.newContext({ serviceWorkers: "block" });
  const resetPage = await resetting.newPage();
  await resetPage.goto(origin);
  await expect(resetPage.locator(".auth-reset")).toHaveCount(0);
  await unlock(resetPage);
  await create(resetPage, "Disposable account");
  const originalFingerprint = await fingerprint(resetPage);
  const sibling = await resetting.newPage();
  await sibling.goto(origin);
  await unlock(sibling);
  // Both windows share a vault: concurrent room additions must merge, not win
  // by last writer, and must appear in the other window without a reload.
  await Promise.all([
    create(resetPage, "Created in first window"),
    create(sibling, "Created in second window"),
  ]);
  for (const page of [resetPage, sibling]) {
    await expect(
      page.getByRole("button", {
        name: "Open Created in first window",
        exact: true,
      }),
    ).toHaveCount(1);
    await expect(
      page.getByRole("button", {
        name: "Open Created in second window",
        exact: true,
      }),
    ).toHaveCount(1);
    await expect(page.locator(".chat-row")).toHaveCount(3);
  }
  await details(resetPage);
  await resetPage.getByRole("button", { name: /^Rename chat/ }).click();
  await resetPage
    .getByRole("textbox", { name: "Chat name" })
    .fill("Renamed across windows");
  await resetPage
    .getByRole("button", { name: "Save name", exact: true })
    .click();
  await expect(
    sibling.getByRole("button", {
      name: "Open Renamed across windows",
      exact: true,
    }),
  ).toHaveCount(1);
  await resetPage.reload();
  await unlock(resetPage);
  await expect(resetPage.locator(".chat-row")).toHaveCount(3);
  await resetPage.reload();
  await resetPage.locator(".auth-reset").waitFor();
  await resetPage.goto(origin + "/#i=" + "A".repeat(43));
  await resetPage.locator(".auth-reset").click();
  const resetDialog = resetPage.getByRole("dialog", {
    name: "Reset account on this device",
  });
  await resetDialog
    .getByRole("button", { name: "Cancel", exact: true })
    .click();
  await expect(resetPage.locator(".auth-reset")).toBeVisible();
  await expect(sibling.locator(".messenger")).toBeVisible();
  await resetPage.locator(".auth-reset").click();
  await resetDialog
    .getByRole("button", { name: "Delete local account", exact: true })
    .click();
  await expect(resetPage.locator(".auth-submit")).toHaveText(
    /Create vault and join chat/,
  );
  await expect(resetPage.locator(".auth-reset")).toHaveCount(0);
  await expect(sibling.locator(".auth-submit")).toHaveText(
    /Create vault \/ unlock/,
  );
  await expect(sibling.locator(".auth-reset")).toHaveCount(0);
  assert.equal(
    await resetPage.evaluate(() => history.state.pendingInvite),
    "i:" + "A".repeat(43),
  );
  assert.equal(
    await resetPage.evaluate(
      () =>
        new Promise((resolve, reject) => {
          const request = indexedDB.open("farchat", 1);
          request.onerror = () => reject(request.error);
          request.onsuccess = () => {
            const db = request.result;
            const read = db.transaction("vault").objectStore("vault").getAll();
            read.onsuccess = () => {
              resolve(read.result.length);
              db.close();
            };
          };
        }),
    ),
    0,
  );
  await resetPage.route("**/storage-test.js", async (route) =>
    route.fulfill({
      contentType: "application/javascript",
      body: await readFile(
        new URL("../client/storage.js", import.meta.url),
        "utf8",
      ),
    }),
  );
  assert.equal(
    await resetPage.evaluate(async () => {
      const storage = await import("/storage-test.js");
      try {
        await storage.put({ salt: "stale-session", box: {} }, "old-vault-salt");
        return false;
      } catch {
        return (await storage.get()) === undefined;
      }
    }),
    true,
    "stale saves must not resurrect a deleted vault",
  );
  // A new password creates fresh identities, with no old chats restored.
  await sibling
    .locator("input[type=password]")
    .fill("a completely new password 456");
  await sibling.locator(".auth-submit").click();
  await backup(sibling);
  await expect(sibling.locator(".messenger")).toBeVisible();
  await expect(sibling.locator(".chat-row")).toHaveCount(0);
  await create(sibling, "Fresh account");
  assert.notEqual(await fingerprint(sibling), originalFingerprint);
  // Export a real room, then restore its identity and catch up after rotation.
  const savedFingerprint = await fingerprint(sibling);
  await sibling
    .getByRole("button", { name: "Download account", exact: true })
    .click();
  const exported = await backup(sibling);
  const accountText = await readFile(await exported.path(), "utf8");
  assert.equal(accountText.includes("Fresh account"), false);
  const accountUpload = {
    name: "farchat-account.json",
    mimeType: "application/json",
    buffer: Buffer.from(accountText),
  };
  await rotate(sibling, 2);
  const restoredContext = await browser.newContext();
  const restoredPage = await restoredContext.newPage();
  await restoredPage.goto(origin);
  await restoredPage
    .getByLabel("Account file", { exact: true })
    .setInputFiles({ ...accountUpload, buffer: Buffer.from("not a backup") });
  await expect(restoredPage.getByRole("alert")).toContainText(
    "Invalid or unsupported",
  );
  await restoredPage
    .getByLabel("Account file", { exact: true })
    .setInputFiles(accountUpload);
  await expect(restoredPage.locator(".auth-submit")).toHaveText(
    "Unlock account file",
  );
  await restoredPage
    .locator("input[type=password]")
    .fill("a wrong file password");
  await restoredPage.locator(".auth-submit").click();
  await expect(restoredPage.getByRole("alert")).toContainText(
    "Unable to open this account file",
  );
  await expect(
    restoredPage.getByRole("button", {
      name: "Forgot password? Reset this device",
      exact: true,
    }),
  ).toHaveCount(0);
  await restoredPage
    .locator("input[type=password]")
    .fill("a completely new password 456");
  await restoredPage.locator(".auth-submit").click();
  await restoredPage.locator(".messenger").waitFor();
  await expect(restoredPage.locator(".account-backup")).toHaveCount(0);
  await restoredPage
    .getByRole("button", { name: "Open Fresh account", exact: true })
    .click();
  assert.equal(await fingerprint(restoredPage), savedFingerprint);
  await details(restoredPage);
  await restoredPage.getByText("Epoch 2", { exact: true }).waitFor();
  await close(restoredPage);
  await restoredPage
    .getByRole("textbox", { name: "Message", exact: true })
    .fill("Restored with the same room identity");
  await restoredPage.getByRole("button", { name: "Send", exact: true }).click();
  await sibling
    .locator(".bubble p")
    .getByText("Restored with the same room identity", { exact: true })
    .waitFor();
  // Replacing an existing vault requires consent and a correct file password.
  await restoredPage.reload();
  await restoredPage
    .getByLabel("Account file", { exact: true })
    .setInputFiles(accountUpload);
  await expect(
    restoredPage.locator(".account-replace input"),
  ).not.toBeChecked();
  await restoredPage
    .locator("input[type=password]")
    .fill("a completely new password 456");
  await restoredPage.locator(".auth-submit").click();
  await expect(restoredPage.locator(".account-backup")).toHaveCount(0);
  await restoredPage
    .getByRole("button", { name: "Cancel file import", exact: true })
    .click();
  await restoredPage
    .locator("input[type=password]")
    .fill("a completely new password 456");
  await restoredPage.locator(".auth-submit").click();
  await restoredPage.locator(".messenger").waitFor();
  await expect(restoredPage.locator(".account-backup")).toHaveCount(0);
  await restoredPage
    .getByRole("button", { name: "Open Fresh account", exact: true })
    .click();
  assert.equal(await fingerprint(restoredPage), savedFingerprint);
  const interruptedSnapshot = JSON.parse(accountText);
  const snapshotKey = await C.passwordKey(
    "a completely new password 456",
    C.unb64(interruptedSnapshot.vault.salt),
  );
  const snapshotData = await C.decrypt(
    snapshotKey,
    interruptedSnapshot.vault.box,
    { vault: 1 },
  );
  Object.values(snapshotData.state.rooms)[0].claiming = true;
  interruptedSnapshot.vault.box = await C.encrypt(snapshotKey, snapshotData, {
    vault: 1,
  });
  await restoredPage.reload();
  await restoredPage.getByLabel("Account file", { exact: true }).setInputFiles({
    ...accountUpload,
    buffer: Buffer.from(JSON.stringify(interruptedSnapshot)),
  });
  await restoredPage.locator(".account-replace input").check();
  await restoredPage
    .locator("input[type=password]")
    .fill("another wrong password");
  await restoredPage.locator(".auth-submit").click();
  await expect(restoredPage.getByRole("alert")).toContainText(
    "Unable to open this account file",
  );
  await restoredPage
    .locator("input[type=password]")
    .fill("a completely new password 456");
  await restoredPage.locator(".auth-submit").click();
  await restoredPage.locator(".messenger").waitFor();
  await expect(restoredPage.locator(".account-backup")).toHaveCount(0);
  await restoredPage
    .getByRole("button", { name: "Open Fresh account", exact: true })
    .click();
  assert.equal(await fingerprint(restoredPage), savedFingerprint);
  await details(restoredPage);
  await restoredPage.getByText("Epoch 2", { exact: true }).waitFor();
  await close(restoredPage);
  await expect(
    restoredPage.getByRole("textbox", { name: "Message", exact: true }),
  ).toBeEnabled();
  await restoredContext.close();
  await resetting.close();
  assert.equal(
    outgoing.some(
      (body) =>
        body.includes("Weekend plans") ||
        body.includes("Design notes") ||
        body.includes("Cosmic Elephant") ||
        body.includes("Tea, trails and quiet chats.") ||
        body.includes("Merry Otter") ||
        body.includes("Shared weekend"),
    ),
    false,
    "chat names and profile plaintext must stay out of API requests",
  );
  assert.deepEqual(errors, []);
  console.log(
    "PASS: E2E chat, attachments, offline rotations/revocation, local titles, stable avatars, mobile navigation, independent scrolling, pinned composer, voice preview/delete/retry and encrypted playback, encrypted replies, bundled protogen stickers and PWA icons, drafts, profile privacy/persistence, checkbox revocation, stale selections, automatic invitations, wrong-password recovery, refresh/lost-response recovery, seven-day links, secure leave, automatic rekey, final-member closure, isolated room identities, device reset and encrypted account export/import",
  );
} finally {
  await browser.close();
  if (server) await new Promise((r) => server.close(r));
  if (app) await app.db.close();
}
