import { test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { createApp } from "../server/app.js";
import * as C from "../shared/crypto.js";
test("encrypted room title is bootstrapped independently of history pages and epochs", async (t) => {
  const app = await createApp({ storage: ":memory:" });
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    await app.db.close();
  });
  const origin = "http://127.0.0.1:" + server.address().port;
  const owner = await C.identity(),
    account = await C.fingerprint(owner.pub),
    key = C.random();
  async function request(path, body) {
    const method = body === undefined ? "GET" : "POST",
      time = Date.now(),
      nonce = C.id();
    const signature = await C.sign(
      owner,
      C.requestData(method, path, body ?? null, account, time, nonce),
    );
    const response = await fetch(origin + path, {
      method,
      headers: {
        "Content-Type": "application/json",
        "X-Farchat-Auth": btoa(
          JSON.stringify({ account, time, nonce, signature }),
        ),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() };
  }
  assert.equal(
    (
      await request("/api/register", {
        pub: owner.pub,
        signature: await C.sign(owner, { v: 1, register: owner.pub }),
      })
    ).status,
    200,
  );
  const room = (await request("/api/rooms", {})).body.room,
    path = "/api/rooms/" + room;
  async function encrypted(type, value, epoch = 1) {
    const context = { v: 1, room, epoch, from: account, id: C.id(), type };
    const box = await C.encrypt(key, value, context);
    return { context, box, signature: await C.sign(owner, { context, box }) };
  }
  for (let i = 0; i < 101; i++)
    assert.equal(
      (
        await request(path, {
          action: "send",
          message: await encrypted("text", { text: "History " + i }),
        })
      ).status,
      200,
    );
  const message = await encrypted("room-title", {
    title: "Private shared title",
  });
  assert.equal((await request(path, { action: "title", message })).status, 200);
  const snapshot = (await request(path)).body;
  assert.equal(snapshot.events.length, 100);
  assert.equal(
    snapshot.events.some((event) => event.kind === "room-title"),
    false,
  );
  assert.deepEqual(
    await C.decrypt(
      key,
      snapshot.title.payload.box,
      snapshot.title.payload.context,
    ),
    { title: "Private shared title" },
  );
  assert.equal(
    JSON.stringify(await app.db.models.event.findAll()).includes(
      "Private shared title",
    ),
    false,
  );
  assert.equal(
    (
      await request(path, {
        action: "title",
        message: await encrypted("text", { title: "Bad type" }),
      })
    ).status,
    400,
  );
  const context = { v: 1, room, epoch: 2, from: account, to: account },
    box = await C.wrap(owner.pub, key, context);
  const data = {
    v: 1,
    type: "rotation",
    room,
    epoch: 2,
    from: account,
    exclude: [],
  };
  assert.equal(
    (
      await request(path, {
        action: "rotate",
        epoch: 1,
        exclude: [],
        rotation: { data, signature: await C.sign(owner, data) },
        envelopes: [
          { context, box, signature: await C.sign(owner, { context, box }) },
        ],
      })
    ).status,
    200,
  );
  assert.equal((await request(path)).body.title, null);
  assert.equal(
    (
      await request(path, {
        action: "title",
        message: await encrypted("room-title", { title: "Retained title" }, 2),
      })
    ).status,
    200,
  );
  assert.equal((await request(path)).body.title.epoch, 2);
});
