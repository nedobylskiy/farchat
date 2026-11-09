import assert from "node:assert/strict";
import * as C from "../shared/crypto.js";
import { INVITATION_LIFETIME_MS } from "../shared/policy.js";
import { invitationToken } from "../shared/invitation-token.js";
import { verifyDeparture } from "../shared/departure.js";
// Run the same lifecycle against Sequelize HTTP and the actual Workers runtime.
export async function membershipScenario({
  request,
  owner,
  guest,
  outsider,
  room,
  path,
  initialKey,
}) {
  let epoch = 1,
    key = initialKey;
  async function envelope(from, to, nextEpoch, nextKey) {
    const context = { v: 1, room, epoch: nextEpoch, from: from.id, to: to.id },
      box = await C.wrap(to.pub, nextKey, context);
    return { context, box, signature: await C.sign(from, { context, box }) };
  }
  async function ticket(from, expiry) {
    const data = {
        v: 1,
        id: C.id(),
        room,
        epoch,
        issuer: from.id,
        expires: expiry,
      },
      ticket = { data, pub: from.pub, signature: await C.sign(from, data) };
    return {
      ticket,
      response: await request(from, path, { action: "invite", ticket }),
    };
  }
  async function message(from) {
    const context = {
        v: 1,
        room,
        epoch,
        from: from.id,
        id: C.id(),
        type: "text",
      },
      box = await C.encrypt(
        key,
        { text: "private lifecycle message" },
        context,
      );
    return { context, box, signature: await C.sign(from, { context, box }) };
  }
  async function leave(who) {
    const data = { v: 1, type: "leave", room, epoch, from: who.id },
      body = {
        action: "leave",
        departure: { data, signature: await C.sign(who, data) },
      };
    const r = await request(who, path, body);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    await verifyDeparture(r.body.departure, { room, account: who.id });
    return body;
  }
  const weekly = await ticket(owner, Date.now() + INVITATION_LIFETIME_MS);
  assert.equal(
    weekly.response.status,
    200,
    "seven-day invitations must be accepted",
  );
  assert.equal(
    weekly.response.body.token,
    await invitationToken(weekly.ticket),
  );
  for (let n = 0; n < 2; n++) {
    const resolved = await request(null, "/api/invitations/resolve", {
      token: weekly.response.body.token,
    });
    assert.equal(resolved.status, 200);
    assert.deepEqual(resolved.body, { ticket: weekly.ticket });
  }
  assert.equal(
    (await request(null, "/api/invitations/resolve", { token: "bad" })).status,
    400,
  );
  assert.equal(
    (await request(null, "/api/invitations/resolve", { token: "A".repeat(43) }))
      .status,
    404,
  );
  assert.equal(
    (await ticket(owner, Date.now() + INVITATION_LIFETIME_MS + 120000)).response
      .status,
    400,
    "more than seven days must be rejected",
  );
  assert.equal((await ticket(owner, Date.now() - 1)).response.status, 400);
  assert.equal(
    (await request(guest, "/api/join", { ticket: weekly.ticket })).status,
    200,
  );
  assert.equal(
    (await request(guest, "/api/join", { ticket: weekly.ticket })).status,
    403,
    "seven-day links remain single-use",
  );
  assert.equal(
    (
      await request(null, "/api/invitations/resolve", {
        token: weekly.response.body.token,
      })
    ).status,
    200,
    "resolving a spent ticket reveals no key and does not reopen admission",
  );
  assert.equal(
    (
      await request(owner, path, {
        action: "approve",
        pending: weekly.ticket.data.id,
        envelope: await envelope(owner, guest, epoch, key),
      })
    ).status,
    200,
  );
  const guestInvite = await ticket(guest, Date.now() + INVITATION_LIFETIME_MS);
  assert.equal(guestInvite.response.status, 200);
  assert.equal(
    (await request(outsider, "/api/join", { ticket: guestInvite.ticket }))
      .status,
    200,
  );
  const pendingLeave = await leave(outsider);
  assert.equal((await request(outsider, path)).body.left, true);
  assert.equal(
    (await request(owner, path)).body.rotationRequired,
    false,
    "withdrawing a pending admission must not rotate keys",
  );
  assert.equal(
    (
      await request(owner, path, {
        action: "approve",
        pending: guestInvite.ticket.data.id,
        envelope: {},
      })
    ).status,
    403,
  );
  assert.equal(
    (
      await request(owner, path, {
        action: "send",
        message: await message(owner),
      })
    ).status,
    200,
  );
  const oldInvite = await ticket(owner, Date.now() + INVITATION_LIFETIME_MS);
  const departure = await leave(guest);
  assert.equal(
    (
      await request(null, "/api/invitations/resolve", {
        token: oldInvite.response.body.token,
      })
    ).status,
    404,
    "departure removes short token mappings",
  );
  assert.equal((await request(guest, path)).body.left, true);
  assert.equal(
    (
      await request(guest, path, {
        action: "leave",
        departure: departure.departure,
      })
    ).body.left,
    true,
    "leaving is idempotent after a lost reply",
  );
  assert.equal(
    (
      await request(guest, path, {
        action: "send",
        message: await message(guest),
      })
    ).status,
    403,
  );
  const sync = (await request(owner, path)).body;
  assert.equal(sync.rotationRequired, true);
  assert.equal(sync.key, null);
  assert.deepEqual(
    sync.members.map((m) => m.id),
    [owner.id],
  );
  await verifyDeparture(sync.departure, { room, epoch, account: guest.id });
  assert.equal(
    (
      await request(owner, path, {
        action: "send",
        message: await message(owner),
      })
    ).status,
    409,
    "old-key writes must stop immediately",
  );
  assert.equal(
    (await ticket(owner, Date.now() + INVITATION_LIFETIME_MS)).response.status,
    409,
  );
  assert.equal(
    (await request(outsider, "/api/join", { ticket: oldInvite.ticket })).status,
    403,
    "departure invalidates existing invites",
  );
  const next = C.random(),
    data = {
      v: 1,
      type: "rotation",
      room,
      epoch: epoch + 1,
      from: owner.id,
      exclude: [],
    };
  assert.equal(
    (
      await request(owner, path, {
        action: "rotate",
        epoch,
        exclude: [],
        rotation: { data, signature: await C.sign(owner, data) },
        envelopes: [await envelope(owner, owner, epoch + 1, next)],
      })
    ).status,
    200,
  );
  epoch++;
  key = next;
  const rekeyed = (await request(owner, path)).body;
  assert.equal(rekeyed.rotationRequired, false);
  assert.equal(rekeyed.epoch, 2);
  assert.deepEqual(
    await C.unwrap(owner, rekeyed.key.payload.box, rekeyed.key.payload.context),
    key,
  );
  assert.equal(
    (
      await request(owner, path, {
        action: "send",
        message: await message(owner),
      })
    ).status,
    200,
  );
  const readmit = await ticket(owner, Date.now() + INVITATION_LIFETIME_MS);
  assert.equal(
    (await request(guest, "/api/join", { ticket: readmit.ticket })).status,
    200,
  );
  assert.equal(
    (
      await request(owner, path, {
        action: "approve",
        pending: readmit.ticket.data.id,
        envelope: await envelope(owner, guest, epoch, key),
      })
    ).status,
    200,
  );
  assert.equal(
    (await request(guest, path)).body.left,
    undefined,
    "explicit readmission clears old departure notices",
  );
  await leave(guest);
  const ownerLeave = await leave(owner); // Last member can close a room even while rekey is required.
  assert.equal((await request(owner, path)).body.left, true);
  assert.equal(
    (
      await request(owner, path, {
        action: "leave",
        departure: ownerLeave.departure,
      })
    ).body.left,
    true,
  );
  assert.equal(
    (
      await request(owner, path, {
        action: "send",
        message: await message(owner),
      })
    ).status,
    403,
  );
  return { pendingLeave, departure, ownerLeave };
}
