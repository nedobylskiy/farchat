import { test } from "node:test";
import assert from "node:assert/strict";
import * as C from "../shared/crypto.js";
import { invitationToken } from "../shared/invitation-token.js";
import {
  parseInvitation,
  shortInvitationToken,
} from "../client/invitations.js";

test("short invitations bind the full signed ticket and preserve legacy links", async () => {
  const who = await C.identity();
  async function ticket() {
    const data = {
      v: 1,
      id: C.id(),
      room: C.id(),
      issuer: await C.fingerprint(who.pub),
      epoch: 1,
      expires: Date.now() + 604800000,
    };
    return { data, pub: who.pub, signature: await C.sign(who, data) };
  }
  const original = await ticket(),
    different = await ticket(),
    token = await invitationToken(original),
    url = "https://chat.example/#i=" + token;
  assert.equal(token.length, 43);
  assert.equal(url.length, 67);
  assert.match(token, /^[A-Za-z0-9_-]+$/);
  assert.equal(shortInvitationToken(url), token);
  assert.equal(shortInvitationToken("i:" + token), token);
  let reads = 0;
  assert.deepEqual(
    await parseInvitation(url, async (received) => {
      reads++;
      assert.equal(received, token);
      return original;
    }),
    original,
  );
  assert.equal(reads, 1);
  assert.equal(
    await C.verify(different.pub, different.data, different.signature),
    true,
  );
  await assert.rejects(
    () => parseInvitation(url, async () => different),
    /Invalid invitation/,
    "even a valid signature on another ticket must not substitute for the committed invitation",
  );
  const forged = {
    ...original,
    data: { ...original.data, expires: original.data.expires + 1000 },
  };
  await assert.rejects(() => parseInvitation("i:" + token, async () => forged));
  const forgedToken = await invitationToken(forged);
  await assert.rejects(
    () => parseInvitation("i:" + forgedToken, async () => forged),
    /Invalid invitation/,
  );
  const reordered = {
    signature: original.signature,
    pub: original.pub,
    data: original.data,
  };
  assert.equal(await invitationToken(reordered), token);
  const legacy =
    "https://chat.example/#invite=" +
    encodeURIComponent(C.b64(C.enc.encode(JSON.stringify(original))));
  assert.ok(legacy.length > 10000);
  assert.deepEqual(await parseInvitation(legacy), original);
  await assert.rejects(
    () => parseInvitation("https://chat.example/#i=bad", async () => original),
    /Invalid invitation/,
  );
});

test("optional invitation nicknames are signed, encrypted and bound to a fragment-only secret", async () => {
  const { sealInviteNickname, openInviteNickname } =
    await import("../client/invite-nickname.js");
  const who = await C.identity();
  const data = {
    v: 1,
    id: C.id(),
    room: C.id(),
    issuer: await C.fingerprint(who.pub),
    epoch: 1,
    expires: Date.now() + 60000,
  };
  const sealed = await sealInviteNickname(data, "Merry Otter");
  data.nickname = sealed.box;
  const ticket = { data, pub: who.pub, signature: await C.sign(who, data) };
  const token = await invitationToken(ticket),
    link = "https://chat.example/#i=" + token + "." + sealed.secret;
  assert.equal(shortInvitationToken(link), token);
  const parsed = await parseInvitation(link, async (received) => {
    assert.equal(received, token);
    return ticket;
  });
  assert.equal(await openInviteNickname(link, parsed), "Merry Otter");
  assert.equal(JSON.stringify(ticket).includes("Merry Otter"), false);
  assert.equal(JSON.stringify(ticket).includes(sealed.secret), false);
  await assert.rejects(
    () => openInviteNickname("i:" + token, parsed),
    /complete link/,
  );
  await assert.rejects(() =>
    openInviteNickname("i:" + token + "." + "A".repeat(43), parsed),
  );
  const changed = structuredClone(ticket);
  changed.data.nickname.cipher = "A".repeat(40);
  await assert.rejects(() => parseInvitation(link, async () => changed));
});
