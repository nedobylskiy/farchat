import { test } from "node:test";
import assert from "node:assert/strict";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import * as C from "../../shared/crypto.js";
import { verifyRotation } from "../../shared/rotation.js";

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), "farchat-worker-"));
  let mf;
  const start = () =>
    new Miniflare(
      convertV4MiniflareOptions({
        modules: true,
        scriptPath: resolve(".wrangler/worker/index.js"),
        compatibilityDate: "2026-01-01",
        durableObjects: { CHAT: { className: "ChatState", useSQLite: true } },
        resourcePersistencePath: dir,
        bindings: { ADMIN_TOKEN: "test-admin" },
        serviceBindings: {
          ASSETS: () =>
            new Response("<!doctype html><title>FarChat</title>", {
              headers: { "Content-Type": "text/html" },
            }),
        },
      }),
    );
  mf = start();
  await mf.ready;
  t.after(async () => {
    await mf.dispose();
    await rm(dir, { recursive: true, force: true });
  });
  async function request(who, path, body, options = {}) {
    const method = body === undefined ? "GET" : "POST",
      headers = { "Content-Type": "application/json", ...options.headers };
    if (who) {
      const account = await C.fingerprint(who.pub),
        time = Date.now(),
        nonce = C.id();
      headers["X-Farchat-Auth"] =
        options.auth ||
        btoa(
          JSON.stringify({
            account,
            time,
            nonce,
            signature: await C.sign(
              who,
              C.requestData(method, path, body ?? null, account, time, nonce),
            ),
          }),
        );
    }
    const response = await mf.dispatchFetch("https://chat.test" + path, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return {
      status: response.status,
      body: await response.json(),
      auth: headers["X-Farchat-Auth"],
    };
  }
  const owner = await C.identity();
  let guest = await C.identity(),
    outsider = await C.identity();
  for (const who of [owner, guest, outsider]) {
    who.id = await C.fingerprint(who.pub);
    assert.equal(
      (
        await request(null, "/api/register", {
          pub: who.pub,
          signature: await C.sign(who, { v: 1, register: who.pub }),
        })
      ).status,
      200,
    );
  }
  const {
      body: { room },
    } = await request(owner, "/api/rooms", {}),
    path = "/api/rooms/" + room;
  let epoch = 1,
    key = C.random();
  async function envelope(to, nextEpoch, nextKey) {
    const context = { v: 1, room, epoch: nextEpoch, from: owner.id, to: to.id },
      box = await C.wrap(to.pub, nextKey, context);
    return { context, box, signature: await C.sign(owner, { context, box }) };
  }
  async function invite() {
    const data = {
        v: 1,
        id: C.id(),
        room,
        epoch,
        issuer: owner.id,
        expires: Date.now() + 60000,
      },
      ticket = { data, pub: owner.pub, signature: await C.sign(owner, data) };
    assert.equal(
      (await request(owner, path, { action: "invite", ticket })).status,
      200,
    );
    return ticket;
  }
  async function rotate(exclude = [], expectedEpoch = epoch) {
    const newKey = C.random(),
      data = {
        v: 1,
        type: "rotation",
        room,
        epoch: expectedEpoch + 1,
        from: owner.id,
        exclude,
      };
    const body = {
      action: "rotate",
      epoch: expectedEpoch,
      exclude,
      rotation: { data, signature: await C.sign(owner, data) },
      envelopes: await Promise.all(
        [owner, guest]
          .filter((w) => !exclude.includes(w.id))
          .map((w) => envelope(w, expectedEpoch + 1, newKey)),
      ),
    };
    const response = await request(owner, path, body);
    if (response.status === 200) {
      key = newKey;
      epoch = expectedEpoch + 1;
    }
    return response;
  }
  async function message(type, value) {
    const context = { v: 1, room, epoch, from: owner.id, id: C.id(), type },
      box = await C.encrypt(key, value, context);
    return { context, box, signature: await C.sign(owner, { context, box }) };
  }
  return {
    request,
    owner,
    get guest() {
      return guest;
    },
    get outsider() {
      return outsider;
    },
    pickGuest(who) {
      if (who === outsider) [guest, outsider] = [outsider, guest];
    },
    room,
    path,
    invite,
    envelope,
    rotate,
    message,
    get epoch() {
      return epoch;
    },
    get key() {
      return key;
    },
    get mf() {
      return mf;
    },
    async restart() {
      await mf.dispose();
      mf = start();
      await mf.ready;
    },
  };
}

test("Workers runtime: atomic invitations, durable epochs, replay protection, revocation and emergency wipe", async (t) => {
  const f = await fixture(t);
  assert.equal((await f.request(f.owner, "/api/rooms", {})).status, 409);
  const ticket = await f.invite();
  const claims = await Promise.all([
    f.request(f.guest, "/api/join", { ticket }),
    f.request(f.outsider, "/api/join", { ticket }),
  ]);
  assert.deepEqual(claims.map((r) => r.status).sort(), [200, 403]);
  const admitted = claims[0].status === 200 ? f.guest : f.outsider;
  f.pickGuest(admitted);
  assert.deepEqual((await f.request(f.guest, f.path)).body, {
    admissionPending: true,
    epoch: 1,
  });
  assert.equal(
    (
      await f.request(f.owner, f.path, {
        action: "approve",
        pending: ticket.data.id,
        envelope: await f.envelope(f.guest, 1, f.key),
      })
    ).status,
    200,
  );
  const text = await f.message("text", { text: "worker encrypted message" });
  assert.equal(
    (await f.request(f.owner, f.path, { action: "send", message: text }))
      .status,
    200,
  );
  assert.equal(
    (await f.request(f.owner, f.path, { action: "send", message: text }))
      .status,
    409,
  );
  const first = (await f.request(f.guest, f.path)).body;
  assert.deepEqual(
    await C.unwrap(f.guest, first.key.payload.box, first.key.payload.context),
    f.key,
  );
  assert.equal(first.events.length, 2);
  assert.equal(
    JSON.stringify(first).includes("worker encrypted message"),
    false,
  );
  const replay = await f.request(f.owner, "/api/rooms");
  assert.equal(
    (await f.request(f.owner, "/api/rooms", undefined, { auth: replay.auth }))
      .status,
    409,
  );
  const stale = await f.invite();
  assert.equal((await f.rotate()).status, 200);
  assert.equal((await f.rotate([], 1)).status, 409);
  assert.equal(
    (await f.request(f.outsider, "/api/join", { ticket: stale })).status,
    403,
  );
  const profile = await f.message("profile", { text: "ephemeral profile" });
  assert.equal(
    (await f.request(f.owner, f.path, { action: "signal", message: profile }))
      .status,
    200,
  );
  assert.equal((await f.request(f.guest, f.path)).body.signals.length, 1);
  await f.restart();
  assert.equal(
    (await f.request(f.owner, "/api/rooms", undefined, { auth: replay.auth }))
      .status,
    409,
  );
  const returning = (await f.request(f.guest, f.path + "?after=999999")).body;
  assert.equal(returning.epoch, 2);
  assert.deepEqual(returning.events, []);
  assert.equal(returning.signals.length, 0);
  await verifyRotation(returning.rotation, { room: f.room, epoch: 2 });
  assert.deepEqual(
    await C.unwrap(
      f.guest,
      returning.key.payload.box,
      returning.key.payload.context,
    ),
    f.key,
  );
  assert.equal((await f.rotate([f.guest.id])).status, 200);
  await f.restart();
  const revoked = (await f.request(f.guest, f.path)).body;
  assert.deepEqual(Object.keys(revoked).sort(), ["revoked", "rotation"]);
  await verifyRotation(revoked.rotation, {
    room: f.room,
    epoch: 3,
    account: f.guest.id,
    revoked: true,
  });
  assert.equal(
    (await f.request(f.guest, f.path, { action: "send", message: text }))
      .status,
    403,
  );
  assert.equal((await f.request(f.outsider, f.path)).status, 403);
  assert.equal(
    (
      await f.request(
        null,
        "/api/admin/compromise",
        { room: f.room },
        { headers: { Authorization: "Bearer wrong" } },
      )
    ).status,
    403,
  );
  assert.equal(
    (
      await f.request(
        null,
        "/api/admin/compromise",
        { room: f.room },
        { headers: { Authorization: "Bearer test-admin" } },
      )
    ).status,
    200,
  );
  assert.equal((await f.request(f.owner, f.path)).body.destroyed, true);
});

test("Workers runtime: 4 MiB encrypted attachment survives SQLite row limits and restart", async (t) => {
  const f = await fixture(t);
  const bytes = new Uint8Array(4 * 1024 * 1024);
  for (let n = 0; n < bytes.length; n++) bytes[n] = n % 251;
  const attachment = await f.message("file", {
    name: "large.bin",
    data: C.b64(bytes),
  });
  assert.equal(
    (await f.request(f.owner, f.path, { action: "send", message: attachment }))
      .status,
    200,
  );
  const nextAttachment = await f.message("file", {
    name: "next.bin",
    data: C.b64(bytes.subarray(0, 2 * 1024 * 1024)),
  });
  assert.equal(
    (
      await f.request(f.owner, f.path, {
        action: "send",
        message: nextAttachment,
      })
    ).status,
    200,
  );
  await f.restart();
  const sync = (await f.request(f.owner, f.path)).body;
  assert.equal(sync.events.length, 1);
  const clear = await C.decrypt(
    f.key,
    sync.events[0].payload.box,
    sync.events[0].payload.context,
  );
  assert.equal(clear.name, "large.bin");
  assert.deepEqual(C.unb64(clear.data), bytes);
  const next = (
    await f.request(f.owner, f.path + "?after=" + sync.events[0].id)
  ).body;
  assert.equal(next.events.length, 1);
  const nextClear = await C.decrypt(
    f.key,
    next.events[0].payload.box,
    next.events[0].payload.context,
  );
  assert.equal(nextClear.name, "next.bin");
  assert.deepEqual(C.unb64(nextClear.data), bytes.subarray(0, 2 * 1024 * 1024));
});

test("Workers runtime: headers, origin checks, malformed JSON and body limits", async (t) => {
  const f = await fixture(t);
  const shell = await f.mf.dispatchFetch("https://chat.test/");
  assert.equal(shell.status, 200);
  assert.match(
    shell.headers.get("Content-Security-Policy"),
    /frame-ancestors 'none'/,
  );
  assert.equal(
    shell.headers.get("Strict-Transport-Security"),
    "max-age=31536000",
  );
  assert.equal(
    (
      await f.request(f.owner, "/api/rooms", undefined, {
        headers: { Origin: "https://other.test" },
      })
    ).status,
    403,
  );
  const invalid = await f.mf.dispatchFetch("https://chat.test/api/register", {
    method: "POST",
    body: "{",
  });
  assert.equal(invalid.status, 400);
  const huge = await f.mf.dispatchFetch("https://chat.test/api/register", {
    method: "POST",
    body: new ReadableStream({
      start(controller) {
        controller.enqueue(new Uint8Array(12 * 1024 * 1024 + 1));
        controller.close();
      },
    }),
    duplex: "half",
  });
  assert.equal(huge.status, 413);
});

test("Workers runtime: seven-day invitations and secure departure lifecycle", async (t) => {
  const { membershipScenario } = await import("../membership-scenarios.js");
  const f = await fixture(t);
  await membershipScenario({
    request: f.request,
    owner: f.owner,
    guest: f.guest,
    outsider: f.outsider,
    room: f.room,
    path: f.path,
    initialKey: f.key,
  });
  await f.restart();
  assert.equal((await f.request(f.owner, f.path)).body.left, true);
  assert.equal((await f.request(f.guest, f.path)).body.left, true);
});

test("Workers runtime: short invitation resolution is persistent, read-only and revoked with the room", async (t) => {
  const f = await fixture(t),
    ticket = await f.invite();
  const { invitationToken } = await import("../../shared/invitation-token.js");
  const token = await invitationToken(ticket);
  assert.deepEqual(
    (await f.request(null, "/api/invitations/resolve", { token })).body,
    { ticket },
  );
  await f.restart();
  assert.deepEqual(
    (await f.request(null, "/api/invitations/resolve", { token })).body,
    { ticket },
  );
  const claims = await Promise.all([
    f.request(f.guest, "/api/join", { ticket }),
    f.request(f.outsider, "/api/join", { ticket }),
  ]);
  assert.deepEqual(claims.map((r) => r.status).sort(), [200, 403]);
  assert.equal(
    (await f.request(null, "/api/invitations/resolve", { token })).status,
    200,
  );
  assert.equal(
    (
      await f.request(
        null,
        "/api/admin/compromise",
        { room: f.room },
        { headers: { Authorization: "Bearer test-admin" } },
      )
    ).status,
    200,
  );
  assert.equal(
    (await f.request(null, "/api/invitations/resolve", { token })).status,
    404,
  );
});
