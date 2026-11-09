import { test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp } from "../server/app.js";
import { verifyRotation } from "../shared/rotation.js";
import * as C from "../shared/crypto.js";

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), "farchat-rotation-"));
  let app, server, base;
  async function start() {
    app = await createApp({ storage: join(dir, "test.sqlite") });
    server = app.listen(0, "127.0.0.1");
    await once(server, "listening");
    base = "http://127.0.0.1:" + server.address().port;
  }
  async function stop() {
    await new Promise((r) => server.close(r));
    await app.db.close();
  }
  await start();
  t.after(async () => {
    await stop();
    await rm(dir, { recursive: true, force: true });
  });
  async function request(who, path, body) {
    const method = body === undefined ? "GET" : "POST",
      time = Date.now(),
      nonce = C.id();
    const auth = {
      account: who.id,
      time,
      nonce,
      signature: await C.sign(
        who,
        C.requestData(method, path, body ?? null, who.id, time, nonce),
      ),
    };
    const r = await fetch(base + path, {
      method,
      headers: {
        "Content-Type": "application/json",
        "X-Farchat-Auth": btoa(JSON.stringify(auth)),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: r.status, body: await r.json() };
  }
  const users = await Promise.all(
    Array.from({ length: 4 }, async () => {
      const who = await C.identity();
      who.id = await C.fingerprint(who.pub);
      assert.equal(
        (
          await request(who, "/api/register", {
            pub: who.pub,
            signature: await C.sign(who, { v: 1, register: who.pub }),
          })
        ).status,
        200,
      );
      return who;
    }),
  );
  const [owner, guest, outsider] = users;
  const room = (await request(owner, "/api/rooms", {})).body.room,
    path = "/api/rooms/" + room;
  let epoch = 1,
    key = C.random(),
    members = [owner];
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
    };
    const ticket = {
      data,
      pub: owner.pub,
      signature: await C.sign(owner, data),
    };
    assert.equal(
      (await request(owner, path, { action: "invite", ticket })).status,
      200,
    );
    return ticket;
  }
  async function admit(who, ticket = undefined) {
    ticket ??= await invite();
    assert.equal((await request(who, "/api/join", { ticket })).status, 200);
    const body = {
      action: "approve",
      pending: ticket.data.id,
      envelope: await envelope(who, epoch, key),
    };
    assert.equal((await request(owner, path, body)).status, 200);
    members.push(who);
  }
  async function rotation(exclude = []) {
    const nextKey = C.random();
    const data = {
      v: 1,
      type: "rotation",
      room,
      epoch: epoch + 1,
      from: owner.id,
      exclude,
    };
    return {
      action: "rotate",
      epoch,
      exclude,
      rotation: { data, signature: await C.sign(owner, data) },
      envelopes: await Promise.all(
        members
          .filter((w) => !exclude.includes(w.id))
          .map((w) => envelope(w, epoch + 1, nextKey)),
      ),
      nextKey,
    };
  }
  async function rotate(exclude = []) {
    const { nextKey, ...body } = await rotation(exclude);
    const r = await request(owner, path, body);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    key = nextKey;
    epoch++;
    members = members.filter((w) => !exclude.includes(w.id));
    return body;
  }
  async function message(text) {
    const context = {
        v: 1,
        room,
        epoch,
        from: owner.id,
        id: C.id(),
        type: "text",
      },
      box = await C.encrypt(key, { text }, context);
    return { context, box, signature: await C.sign(owner, { context, box }) };
  }
  await admit(guest);
  return {
    users,
    owner,
    guest,
    outsider,
    room,
    path,
    request,
    admit,
    invite,
    rotation,
    rotate,
    message,
    get epoch() {
      return epoch;
    },
    get key() {
      return key;
    },
    get app() {
      return app;
    },
    restart: async () => {
      await stop();
      await start();
    },
  };
}

test("offline retained member receives latest rotation and key before a full page of old history", async (t) => {
  const f = await fixture(t),
    oldKey = f.key;
  const records = [];
  for (let n = 0; n < 105; n++)
    records.push({
      room: f.room,
      epoch: 1,
      kind: "message",
      from: f.owner.id,
      to: null,
      payload: await f.message("old " + n),
    });
  await f.app.db.models.event.bulkCreate(records);
  await f.rotate();
  const skippedKey = f.key;
  await f.rotate();
  const fresh = await f.message("latest epoch");
  assert.equal(
    (await f.request(f.owner, f.path, { action: "send", message: fresh }))
      .status,
    200,
  );
  const sync = (await f.request(f.guest, f.path + "?after=0")).body;
  assert.equal(sync.events.length, 100);
  assert.ok(sync.events.every((e) => e.epoch === 1));
  assert.equal(sync.epoch, 3);
  await verifyRotation(sync.rotation, { room: f.room, epoch: 3 });
  const key = await C.unwrap(
    f.guest,
    sync.key.payload.box,
    sync.key.payload.context,
  );
  assert.deepEqual(key, f.key);
  assert.notDeepEqual(key, oldKey);
  assert.notDeepEqual(key, skippedKey);
  const second = (
    await f.request(f.guest, f.path + "?after=" + sync.events.at(-1).id)
  ).body;
  const received = second.events.find(
    (e) => e.payload.context?.id === fresh.context.id,
  );
  assert.ok(received);
  assert.equal(
    (await C.decrypt(key, received.payload.box, received.payload.context)).text,
    "latest epoch",
  );
  await assert.rejects(() =>
    C.decrypt(key, records[0].payload.box, records[0].payload.context),
  );
  const advanced = (await f.request(f.guest, f.path + "?after=999999")).body;
  assert.deepEqual(advanced.events, []);
  assert.equal(advanced.key.epoch, 3);
  assert.equal(advanced.rotation.data.epoch, 3);
});

test("offline revoked member receives persistent signed rotation notice without any keys or history", async (t) => {
  const f = await fixture(t);
  await f.rotate([f.guest.id]);
  await f.rotate();
  await f.rotate();
  await f.restart();
  for (const cursor of [0, 999999]) {
    const response = await f.request(f.guest, f.path + "?after=" + cursor);
    assert.equal(response.status, 200);
    const revoked = response.body;
    assert.equal(revoked.revoked, true);
    assert.deepEqual(Object.keys(revoked).sort(), ["revoked", "rotation"]);
    const notice = await verifyRotation(revoked.rotation, {
      room: f.room,
      epoch: 2,
      account: f.guest.id,
      revoked: true,
    });
    assert.deepEqual(notice.exclude, [f.guest.id]);
    assert.equal(JSON.stringify(revoked).includes("cipher"), false);
  }
  assert.equal((await f.request(f.outsider, f.path)).status, 403);
  assert.equal(
    (
      await f.request(f.guest, f.path, {
        action: "send",
        message: await f.message("forbidden"),
      })
    ).status,
    403,
  );
  assert.equal(
    (await f.request(f.guest, f.path, { action: "rotate" })).status,
    403,
  );
});

test("rotation invalidates unclaimed invites and pending admissions; explicit readmission clears revocation", async (t) => {
  const f = await fixture(t),
    unclaimed = await f.invite(),
    pending = await f.invite();
  assert.equal(
    (await f.request(f.outsider, "/api/join", { ticket: pending })).status,
    200,
  );
  await f.rotate([f.guest.id]);
  assert.equal(
    (await f.request(f.outsider, "/api/join", { ticket: unclaimed })).status,
    403,
  );
  assert.equal(
    (
      await f.request(f.owner, f.path, {
        action: "approve",
        pending: pending.data.id,
        envelope: {},
      })
    ).status,
    403,
  );
  assert.equal((await f.request(f.guest, f.path)).body.revoked, true);
  await f.admit(f.guest);
  const restored = (await f.request(f.guest, f.path)).body;
  assert.equal(restored.revoked, undefined);
  assert.equal(restored.epoch, 2);
  assert.deepEqual(
    await C.unwrap(
      f.guest,
      restored.key.payload.box,
      restored.key.payload.context,
    ),
    f.key,
  );
});

test("concurrent rotations have one winner; malformed rotation cannot partially revoke membership", async (t) => {
  const f = await fixture(t),
    first = await f.rotation([f.guest.id]),
    second = await f.rotation([f.guest.id]);
  const { nextKey, ...bad } = first;
  bad.rotation = { ...bad.rotation, data: { ...bad.rotation.data, epoch: 99 } };
  assert.equal((await f.request(f.owner, f.path, bad)).status, 400);
  assert.equal((await f.request(f.guest, f.path)).body.epoch, 1);
  const requests = [first, second].map(({ nextKey, ...body }) =>
    f.request(f.owner, f.path, body),
  );
  const results = await Promise.all(requests);
  assert.deepEqual(results.map((r) => r.status).sort(), [200, 409]);
  assert.equal(await f.app.db.models.revocation.count(), 1);
  assert.equal((await f.request(f.guest, f.path)).body.rotation.data.epoch, 2);
  const tampered = (await f.request(f.guest, f.path)).body.rotation;
  tampered.data.exclude = [];
  await assert.rejects(() =>
    verifyRotation(tampered, {
      room: f.room,
      account: f.guest.id,
      revoked: true,
    }),
  );
});
