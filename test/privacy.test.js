import { test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { createApp } from "../server/app.js";
import * as C from "../shared/crypto.js";

test("room credentials cannot be reused across rooms or carry profile fields", async (t) => {
  const app = await createApp({ storage: ":memory:" }),
    server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    await new Promise((r) => server.close(r));
    await app.db.close();
  });
  const base = "http://127.0.0.1:" + server.address().port;
  async function request(who, path, body) {
    const method = body === undefined ? "GET" : "POST",
      time = Date.now(),
      nonce = C.id(),
      account = await C.fingerprint(who.pub);
    const signature = await C.sign(
      who,
      C.requestData(method, path, body ?? null, account, time, nonce),
    );
    const response = await fetch(base + path, {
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
  const a = await C.identity(),
    b = await C.identity(),
    c = await C.identity();
  const privatePub = {
    ...c.pub,
    name: "Identifying name",
    email: "private@example.test",
  };
  assert.equal(
    (
      await request(c, "/api/register", {
        pub: privatePub,
        signature: await C.sign(c, { v: 1, register: privatePub }),
      })
    ).status,
    400,
  );
  assert.equal(await app.db.models.account.count(), 0);
  for (const who of [a, b, c])
    assert.equal(
      (
        await request(who, "/api/register", {
          pub: who.pub,
          signature: await C.sign(who, { v: 1, register: who.pub }),
        })
      ).status,
      200,
    );
  const first = (await request(a, "/api/rooms", {})).body.room,
    second = (await request(b, "/api/rooms", {})).body.room;
  assert.equal((await request(a, "/api/rooms", {})).status, 409);
  assert.equal(await app.db.models.room.count(), 2);
  assert.equal((await request(a, "/api/rooms/" + second)).status, 403);
  assert.equal((await request(b, "/api/rooms/" + first)).status, 403);
  const firstRoster = (await request(a, "/api/rooms/" + first)).body.members,
    secondRoster = (await request(b, "/api/rooms/" + second)).body.members;
  assert.notEqual(firstRoster[0].id, secondRoster[0].id);
  assert.notDeepEqual(firstRoster[0].pub, secondRoster[0].pub);
  for (const member of [...firstRoster, ...secondRoster]) {
    assert.deepEqual(Object.keys(member).sort(), ["id", "pub"]);
    assert.deepEqual(Object.keys(member.pub).sort(), [
      "dh",
      "kem",
      "pq",
      "sign",
    ]);
  }
  const data = {
      v: 1,
      id: C.id(),
      room: second,
      epoch: 1,
      issuer: await C.fingerprint(b.pub),
      expires: Date.now() + 60000,
    },
    ticket = { data, pub: b.pub, signature: await C.sign(b, data) };
  assert.equal(
    (await request(b, "/api/rooms/" + second, { action: "invite", ticket }))
      .status,
    200,
  );
  assert.equal((await request(a, "/api/join", { ticket })).status, 409);
  assert.equal((await app.db.models.invite.findByPk(data.id)).used, false);
  assert.equal((await request(c, "/api/join", { ticket })).status, 200);
  assert.equal((await request(c, "/api/rooms", {})).status, 409); // Pending admission also binds the identity.
  const pending = await request(c, "/api/rooms/" + second);
  assert.equal(pending.status, 200);
  assert.deepEqual(pending.body, { admissionPending: true, epoch: 1 });
  const scopes = await app.db.models.credentialScope.findAll();
  assert.equal(scopes.length, 3);
  assert.equal(JSON.stringify(scopes).includes("private@example.test"), false);
});
