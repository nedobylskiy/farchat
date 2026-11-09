import { test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { createApp } from "../server/app.js";
import * as C from "../shared/crypto.js";
test("hybrid encryption, dual signatures and authenticated context", async () => {
  const a = await C.identity(),
    b = await C.identity(),
    context = { room: "test", epoch: 1 },
    key = C.random();
  const sig = await C.sign(a, context);
  assert.equal(await C.verify(a.pub, context, sig), true);
  assert.equal(await C.verify(a.pub, { ...context, epoch: 2 }, sig), false);
  const box = await C.wrap(b.pub, key, context);
  assert.deepEqual(await C.unwrap(b, box, context), key);
  await assert.rejects(() => C.unwrap(a, box, context));
  await assert.rejects(() => C.unwrap(b, box, { ...context, epoch: 2 }));
  const message = await C.encrypt(key, { text: "secret" }, context);
  assert.deepEqual(await C.decrypt(key, message, context), { text: "secret" });
  await assert.rejects(() => C.decrypt(key, message, { ...context, epoch: 2 }));
});
test("invitation → approval → file → rotation → exclusion → server wipe", async (t) => {
  const app = await createApp({
    storage: ":memory:",
    adminToken: "test-admin",
  });
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    await new Promise((r) => server.close(r));
    await app.db.close();
  });
  const base = "http://127.0.0.1:" + server.address().port;
  const a = await C.identity(),
    b = await C.identity(),
    c = await C.identity();
  for (const x of [a, b, c]) x.id = await C.fingerprint(x.pub);
  async function request(x, path, body, authOverride) {
    const method = body === undefined ? "GET" : "POST";
    const headers = { "Content-Type": "application/json" };
    if (x) {
      const time = Date.now(),
        nonce = C.id();
      headers["X-Farchat-Auth"] =
        authOverride ||
        btoa(
          JSON.stringify({
            account: x.id,
            time,
            nonce,
            signature: await C.sign(
              x,
              C.requestData(method, path, body ?? null, x.id, time, nonce),
            ),
          }),
        );
    }
    const response = await fetch(base + path, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return {
      status: response.status,
      value: await response.json(),
      auth: headers["X-Farchat-Auth"],
    };
  }
  for (const x of [a, b, c])
    assert.equal(
      (
        await request(null, "/api/register", {
          pub: x.pub,
          signature: await C.sign(x, { v: 1, register: x.pub }),
        })
      ).status,
      200,
    );
  const created = await request(a, "/api/rooms", {}),
    room = created.value.room,
    path = "/api/rooms/" + room;
  assert.equal((await request(c, path)).status, 403);
  const data = {
    v: 1,
    id: C.id(),
    room,
    issuer: a.id,
    epoch: 1,
    expires: Date.now() + 60000,
  };
  const ticket = { data, pub: a.pub, signature: await C.sign(a, data) };
  assert.equal(
    (await request(a, path, { action: "invite", ticket })).status,
    200,
  );
  const claims = await Promise.all([
    request(b, "/api/join", { ticket }),
    request(c, "/api/join", { ticket }),
  ]);
  assert.deepEqual(claims.map((x) => x.status).sort(), [200, 403]);
  const guest = claims[0].status === 200 ? b : c;
  const key = C.random();
  async function envelope(to, epoch, key) {
    const context = { v: 1, room, epoch, from: a.id, to: to.id };
    const box = await C.wrap(to.pub, key, context);
    return { context, box, signature: await C.sign(a, { context, box }) };
  }
  const env = await envelope(guest, 1, key);
  assert.equal(
    (
      await request(a, path, {
        action: "approve",
        pending: data.id,
        envelope: env,
      })
    ).status,
    200,
  );
  let sync = await request(guest, path);
  assert.deepEqual(
    await C.unwrap(guest, sync.value.events[0].payload.box, env.context),
    key,
  );
  const context = {
      v: 1,
      room,
      epoch: 1,
      from: a.id,
      id: C.id(),
      type: "file",
    },
    box = await C.encrypt(
      key,
      { name: "hello.txt", data: C.b64(C.enc.encode("private file")) },
      context,
    );
  const message = {
    context,
    box,
    signature: await C.sign(a, { context, box }),
  };
  assert.equal(
    (await request(a, path, { action: "send", message })).status,
    200,
  );
  assert.equal(
    (await request(a, path, { action: "send", message })).status,
    409,
  );
  const signal = { ...context, id: C.id(), type: "profile" },
    signalBox = await C.encrypt(key, { text: "public profile" }, signal);
  assert.equal(
    (
      await request(a, path, {
        action: "signal",
        message: {
          context: signal,
          box: signalBox,
          signature: await C.sign(a, { context: signal, box: signalBox }),
        },
      })
    ).status,
    200,
  );
  sync = await request(guest, path);
  assert.equal(sync.value.signals.length, 1);
  assert.equal(
    JSON.stringify(sync.value.events).includes("private file"),
    false,
  );
  assert.equal(sync.value.events.length, 2);
  const newKey = C.random();
  assert.equal(
    (
      await request(a, path, {
        action: "rotate",
        rotation: await (async () => {
          const data = {
            v: 1,
            type: "rotation",
            room,
            epoch: 2,
            from: a.id,
            exclude: [guest.id],
          };
          return { data, signature: await C.sign(a, data) };
        })(),
        epoch: 1,
        exclude: [guest.id],
        envelopes: [await envelope(a, 2, newKey)],
      })
    ).status,
    200,
  );
  assert.equal((await request(guest, path)).value.revoked, true);
  assert.equal(
    (await request(a, path, { action: "send", message })).status,
    400,
  );
  const result = await request(a, path);
  assert.equal(result.value.epoch, 2);
  assert.equal(result.value.signals.length, 0);
  assert.equal(result.value.events.length, 3);
  assert.equal(
    await app.db.models.event.count({ where: { room, kind: "key", epoch: 1 } }),
    0,
  );
  assert.equal(
    await app.db.models.event.count({
      where: { room, kind: "message", epoch: 1 },
    }),
    1,
  );
  await assert.rejects(() => C.decrypt(newKey, box, context));
  const replay = await request(a, "/api/rooms");
  assert.equal(
    (await request(a, "/api/rooms", undefined, replay.auth)).status,
    409,
  );
  const wipe = await fetch(base + "/api/admin/compromise", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: "Bearer test-admin",
    },
    body: JSON.stringify({ room }),
  });
  assert.equal(wipe.status, 200);
  assert.equal((await request(a, path)).value.destroyed, true);
});
