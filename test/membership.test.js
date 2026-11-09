import { test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { createApp } from "../server/app.js";
import * as C from "../shared/crypto.js";
import { membershipScenario } from "./membership-scenarios.js";
test("seven-day invitations, withdrawal, secure leave, rekey, readmission and closing the last member", async (t) => {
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
      headers = { "Content-Type": "application/json" };
    if (who)
      headers["X-Farchat-Auth"] = btoa(
        JSON.stringify({
          account: who.id,
          time,
          nonce,
          signature: await C.sign(
            who,
            C.requestData(method, path, body ?? null, who.id, time, nonce),
          ),
        }),
      );
    const r = await fetch(base + path, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: r.status, body: await r.json() };
  }
  const users = await Promise.all(
    Array.from({ length: 3 }, async () => {
      const who = await C.identity();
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
      return who;
    }),
  );
  const [owner, guest, outsider] = users;
  const room = (await request(owner, "/api/rooms", {})).body.room;
  await membershipScenario({
    request,
    owner,
    guest,
    outsider,
    room,
    path: "/api/rooms/" + room,
    initialKey: C.random(),
  });
  assert.equal(await app.db.models.member.count(), 0);
  assert.equal(await app.db.models.event.count(), 0);
  assert.equal(await app.db.models.inviteToken.count(), 0);
  assert.equal((await app.db.models.room.findByPk(room)).destroyed, true);
});
