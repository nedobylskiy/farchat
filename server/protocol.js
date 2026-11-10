import { invitationToken } from "../shared/invitation-token.js";
import { INVITATION_LIFETIME_MS } from "../shared/policy.js";
import {
  verify,
  fingerprint,
  requestData,
  id,
  unb64,
  enc,
  canonical,
} from "../shared/crypto.js";
export const fail = (status, message) => {
  throw Object.assign(new Error(message), { status });
};
async function equalSecret(a, b) {
  const [x, y] = await Promise.all(
    [a, b].map((s) => crypto.subtle.digest("SHA-256", enc.encode(s))),
  );
  let diff = 0;
  const left = new Uint8Array(x),
    right = new Uint8Array(y);
  for (let n = 0; n < left.length; n++) diff |= left[n] ^ right[n];
  return diff === 0;
}
export function createProtocol({ store, adminToken, signals }) {
  return async ({ method, path, headers, body }) => {
    const url = new URL(path, "https://localhost");
    return store.atomic(async (t) => {
      const membership = async (room, account) => {
        if (!(await t.isMember(room, account))) fail(403, "Access denied");
      };
      const bindCredential = async (account, room) => {
        const scope = await t.getScope(account);
        if (
          (scope && scope.room !== room) ||
          (await t.hasOtherMembership(account, room))
        )
          fail(409, "Use a separate identity for each room");
        if (!scope) await t.putScope(account, room);
      };
      if (url.pathname === "/api/register" && method === "POST") {
        if (
          !body?.pub ||
          Object.keys(body.pub).sort().join(",") !== "dh,kem,pq,sign" ||
          JSON.stringify(body).length > 30000 ||
          !(await verify(
            body.pub,
            { v: 1, register: body.pub },
            body.signature,
          ))
        )
          fail(400, "Invalid identity");
        const account = await fingerprint(body.pub);
        await t.putAccount(account, body.pub);
        return { account };
      }
      if (url.pathname === "/api/admin/compromise" && method === "POST") {
        if (
          !adminToken ||
          !(await equalSecret(
            headers.get("authorization") || "",
            `Bearer ${adminToken}`,
          ))
        )
          fail(403, "Forbidden");
        const room = await t.getRoom(body.room);
        if (!room) fail(404, "Room missing");
        await t.deleteEvents(room.id);
        await t.deletePending(room.id);
        await t.deleteInvites(room.id);
        t.afterCommit(() => signals.clear(room.id));
        await t.updateRoom(room.id, { destroyed: true, epoch: room.epoch + 1 });
        return { ok: true };
      }
      if (url.pathname === "/api/invitations/resolve" && method === "POST") {
        const token = body?.token;
        if (typeof token !== "string" || !/^[-_A-Za-z0-9]{43}$/.test(token))
          fail(400, "Invalid invitation token");
        const mapping = await t.getInviteToken(token),
          invite = mapping ? await t.getInvite(mapping.invite) : null;
        if (!invite || (await invitationToken(invite.ticket)) !== token)
          fail(
            404,
            "Invitation unavailable. It may have been revoked; ask a member for a new link.",
          );
        // Resolving public signed metadata never consumes the capability. Used
        // and expired tickets remain resolvable; admission still enforces both.
        return { ticket: invite.ticket };
      }
      let auth;
      try {
        auth = JSON.parse(
          new TextDecoder().decode(unb64(headers.get("x-farchat-auth") || "")),
        );
      } catch {
        fail(401, "Authentication required");
      }
      if (
        !auth ||
        typeof auth.nonce !== "string" ||
        auth.nonce.length < 16 ||
        auth.nonce.length > 100 ||
        typeof auth.account !== "string" ||
        !Number.isSafeInteger(auth.time) ||
        Math.abs(Date.now() - auth.time) > 60000
      )
        fail(401, "Expired authentication");
      const account = await t.getAccount(auth.account);
      if (
        !account ||
        !(await verify(
          account.pub,
          requestData(method, path, body, auth.account, auth.time, auth.nonce),
          auth.signature,
        ))
      )
        fail(401, "Bad signature");
      await t.pruneNonces(Date.now());
      if (await t.hasNonce(auth.account + auth.nonce)) fail(409, "Replay");
      await t.putNonce(auth.account + auth.nonce, Date.now() + 120000);
      const me = account.id;
      if (url.pathname === "/api/rooms") {
        if (method === "GET") {
          const members = await t.getMemberships(me);
          return { rooms: members.map((m) => m.room) };
        }
        if (method === "POST") {
          const room = await t.createRoom(id());
          await bindCredential(me, room.id);
          await t.addMember(room.id, me);
          return { room: room.id, epoch: 1 };
        }
      }
      if (url.pathname === "/api/join" && method === "POST") {
        const invite = await t.getInvite(body.ticket?.data?.id);
        if (
          !invite ||
          invite.used ||
          Number(invite.expires) < Date.now() ||
          canonical(invite.ticket) !== canonical(body.ticket)
        )
          fail(403, "Invitation expired or already used");
        const room = await t.getRoom(invite.room);
        if (room.destroyed) fail(410, "Room destroyed");
        await membership(room.id, invite.issuer);
        if (await t.isMember(room.id, me)) fail(409, "Already a member");
        await bindCredential(me, room.id);
        await t.useInvite(invite.id);
        await t.addPending({
          id: invite.id,
          room: room.id,
          account: me,
          issuer: invite.issuer,
          ticket: invite.ticket,
        });
        return { room: room.id };
      }
      const match = url.pathname.match(/^\/api\/rooms\/([\w-]+)$/);
      if (!match) fail(404, "Unknown route");
      const room = await t.getRoom(match[1]);
      if (!room) fail(404, "Room missing");
      const currentMember = await t.isMember(room.id, me);
      const withdrawing =
        !currentMember &&
        method === "POST" &&
        body?.action === "leave" &&
        (await t.hasPending(room.id, me));
      if (!currentMember && !withdrawing) {
        if (method === "GET" && (await t.hasPending(room.id, me)))
          return { admissionPending: true, epoch: room.epoch };
        const revocation =
          (method === "GET" ||
            (method === "POST" && body?.action === "leave")) &&
          (await t.getRevocation(room.id, me));
        if (revocation) {
          if (revocation.notice.data.type === "leave")
            return { left: true, departure: revocation.notice };
          return { revoked: true, rotation: revocation.notice };
        }
        fail(403, "Access denied");
      }
      if (room.destroyed) return { destroyed: true, epoch: room.epoch };
      const members = await t.getMembers(room.id);
      if (method === "GET") {
        const accounts = await t.getAccounts(members.map((m) => m.account));
        const pending = await t.getPendingForIssuer(room.id, me);
        const candidates = await t.getAccounts(pending.map((p) => p.account));
        const after = Number(url.searchParams.get("after") || 0);
        if (!Number.isSafeInteger(after) || after < 0)
          fail(400, "Invalid cursor");
        const events = await t.getEvents(room.id, after, me);
        const latestKey = await t.latestEvent(room.id, "key", room.epoch, me);
        const latestRotation = await t.latestEvent(
          room.id,
          "rotation",
          room.epoch,
        );
        const departure = await t.latestEvent(room.id, "leave", room.epoch);
        return {
          rotationRequired: Boolean(departure),
          departure: departure?.payload || null,
          rotation: latestRotation?.payload || null,
          key: latestKey,
          title: await t.latestEvent(room.id, "room-title", room.epoch),
          signals: signals.get(room.id),
          epoch: room.epoch,
          members: accounts.map((a) => ({ id: a.id, pub: a.pub })),
          pending: pending.map((p) => ({
            ...p,
            pub: candidates.find((a) => a.id === p.account)?.pub,
          })),
          events,
        };
      }
      if (method !== "POST") fail(405, "Unsupported method");
      const emit = (kind, payload, to = null) =>
        t.addEvent({
          room: room.id,
          epoch: room.epoch,
          kind,
          from: me,
          to,
          messageId:
            kind === "message"
              ? room.id + ":" + me + ":" + payload.context.id
              : null,
          payload,
        });
      if (body.action === "leave") {
        const d = body.departure?.data;
        if (
          d?.v !== 1 ||
          d.type !== "leave" ||
          d.room !== room.id ||
          d.epoch !== room.epoch ||
          d.from !== me ||
          !(await verify(account.pub, d, body.departure.signature))
        )
          fail(400, "Invalid departure notice");
        const departure = {
          data: d,
          signature: body.departure.signature,
          pub: account.pub,
        };
        await t.deletePending(room.id, me);
        await t.deleteRevocation(room.id, me);
        await t.addRevocation(room.id, me, departure);
        if (currentMember) {
          await t.removeMembers(room.id, [me]);
          await t.deleteInvites(room.id);
          await t.deletePending(room.id);
          t.afterCommit(() => signals.clear(room.id));
          if (members.length === 1) {
            await t.deleteEvents(room.id);
            await t.updateRoom(room.id, {
              epoch: room.epoch + 1,
              destroyed: true,
            });
          } else {
            await t.deleteEvents(room.id, "key");
            await emit("leave", departure);
          }
        }
        return { left: true, departure };
      }
      if (
        body.action !== "rotate" &&
        (await t.latestEvent(room.id, "leave", room.epoch))
      )
        fail(409, "A member left. Rotate the key before continuing.");
      if (body.action === "invite") {
        const ticket = body.ticket,
          d = ticket?.data;
        if (
          !d ||
          (d.nickname !== undefined &&
            (!d.nickname ||
              typeof d.nickname.nonce !== "string" ||
              typeof d.nickname.cipher !== "string" ||
              d.nickname.cipher.length > 512)) ||
          JSON.stringify(ticket).length > 30000 ||
          (await fingerprint(ticket.pub)) !== me ||
          d.v !== 1 ||
          d.room !== room.id ||
          d.issuer !== me ||
          d.epoch !== room.epoch ||
          typeof d.id !== "string" ||
          d.id.length > 100 ||
          !Number.isSafeInteger(d.expires) ||
          d.expires <= Date.now() ||
          d.expires > auth.time + INVITATION_LIFETIME_MS ||
          !(await verify(account.pub, d, ticket.signature))
        )
          fail(400, "Invalid invitation");
        const token = await invitationToken(ticket);
        await t.addInvite({
          token,
          id: d.id,
          room: room.id,
          issuer: me,
          expires: d.expires,
          ticket,
        });
        return { ok: true, token };
      }
      if (body.action === "approve") {
        const p = await t.getPending(body.pending);
        if (
          !p ||
          p.room !== room.id ||
          p.issuer !== me ||
          p.ticket.data.epoch !== room.epoch
        )
          fail(403, "Invalid pending invitation");
        await validateEnvelope(
          body.envelope,
          room.id,
          room.epoch,
          me,
          p.account,
          account.pub,
        );
        await t.addMember(room.id, p.account);
        await t.deleteRevocation(room.id, p.account);
        await emit("key", body.envelope, p.account);
        await t.deletePending(room.id, p.account);
        return { ok: true };
      }
      if (body.action === "rotate") {
        if (
          body.epoch !== room.epoch ||
          !Array.isArray(body.exclude) ||
          !Array.isArray(body.envelopes)
        )
          fail(409, "Epoch mismatch");
        const notice = body.rotation,
          d = notice?.data;
        if (
          d?.v !== 1 ||
          d.type !== "rotation" ||
          d.room !== room.id ||
          d.epoch !== room.epoch + 1 ||
          d.from !== me ||
          JSON.stringify(d.exclude) !== JSON.stringify(body.exclude) ||
          !(await verify(account.pub, d, notice.signature))
        )
          fail(400, "Invalid rotation notice");
        const rotation = {
          data: d,
          signature: notice.signature,
          pub: account.pub,
        };
        const remaining = members
          .map((m) => m.account)
          .filter((a) => !body.exclude.includes(a));
        if (
          !remaining.includes(me) ||
          body.exclude.some((a) => !members.some((m) => m.account === a)) ||
          new Set(body.exclude).size !== body.exclude.length
        )
          fail(400, "Invalid exclusions");
        if (
          body.envelopes.length !== remaining.length ||
          new Set(body.envelopes.map((e) => e.context.to)).size !==
            remaining.length
        )
          fail(400, "Missing envelopes");
        for (const e of body.envelopes) {
          if (!remaining.includes(e.context.to)) fail(400, "Invalid recipient");
          await validateEnvelope(
            e,
            room.id,
            room.epoch + 1,
            me,
            e.context.to,
            account.pub,
          );
        }
        t.afterCommit(() => signals.clear(room.id));
        room.epoch++;
        await t.updateRoom(room.id, { epoch: room.epoch });
        await t.removeMembers(room.id, body.exclude);
        await t.deleteInvites(room.id);
        await t.deletePending(room.id);
        // Retain old message ciphertext, but remove recoverable old key envelopes.
        await t.deleteEvents(room.id, "key");
        for (const revoked of body.exclude)
          await t.addRevocation(room.id, revoked, rotation);
        await emit("rotation", rotation);
        // Clients erase cached keys when observing the new epoch.
        for (const e of body.envelopes) await emit("key", e, e.context.to);
        return { epoch: room.epoch };
      }
      if (
        body.action === "send" ||
        body.action === "signal" ||
        body.action === "title"
      ) {
        const p = body.message,
          c = p?.context;
        if (
          c?.v !== 1 ||
          c.room !== room.id ||
          c.epoch !== room.epoch ||
          c.from !== me ||
          typeof c.id !== "string" ||
          c.id.length > 100 ||
          typeof c.type !== "string" ||
          c.type.length > 80 ||
          !p.box ||
          typeof p.box.cipher !== "string" ||
          p.box.cipher.length > 10 * 1024 * 1024 ||
          !(await verify(account.pub, { context: c, box: p.box }, p.signature))
        )
          fail(400, "Invalid encrypted event");
        if (
          body.action === "title" &&
          (c.type !== "room-title" || p.box.cipher.length > 4096)
        )
          fail(400, "Invalid encrypted room title");
        if (body.action === "title") await emit("room-title", p);
        else if (body.action === "signal")
          t.afterCommit(() => signals.put(room.id, me, p));
        else await emit("message", p);
        return { ok: true };
      }
      fail(400, "Unknown action");
    });
  };
}
async function validateEnvelope(e, room, epoch, from, to, pub) {
  if (
    e?.context?.room !== room ||
    e.context.epoch !== epoch ||
    e.context.from !== from ||
    e.context.to !== to ||
    e.context.v !== 1 ||
    !e.box ||
    !(await verify(pub, { context: e.context, box: e.box }, e.signature))
  )
    fail(400, "Invalid key envelope");
}
