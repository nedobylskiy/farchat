import http from "node:http";
import https from "node:https";
import { readFile } from "node:fs/promises";
import { resolve, extname } from "node:path";
import { timingSafeEqual } from "node:crypto";
import { Sequelize, DataTypes, Op } from "sequelize";
import { verify, fingerprint, requestData, id } from "../shared/crypto.js";
const fail = (status, message) => {
  throw Object.assign(new Error(message), { status });
};
export async function createApp({
  database = process.env.DATABASE_URL,
  storage = process.env.SQLITE_PATH || "farchat.sqlite",
  adminToken = process.env.ADMIN_TOKEN,
  dist = resolve("dist"),
} = {}) {
  const db = database
    ? new Sequelize(database, { logging: false })
    : new Sequelize({ dialect: "sqlite", storage, logging: false });
  const Account = db.define("account", {
    id: { type: DataTypes.STRING, primaryKey: true },
    pub: { type: DataTypes.JSON, allowNull: false },
  });
  const Scope = db.define("credentialScope", {
    account: { type: DataTypes.STRING, primaryKey: true },
    room: { type: DataTypes.STRING, allowNull: false },
  });
  const Room = db.define("room", {
    id: { type: DataTypes.STRING, primaryKey: true },
    epoch: { type: DataTypes.INTEGER, defaultValue: 1 },
    destroyed: { type: DataTypes.BOOLEAN, defaultValue: false },
  });
  const Member = db.define(
    "member",
    { room: DataTypes.STRING, account: DataTypes.STRING },
    { indexes: [{ unique: true, fields: ["room", "account"] }] },
  );
  const Invite = db.define("invite", {
    id: { type: DataTypes.STRING, primaryKey: true },
    room: DataTypes.STRING,
    issuer: DataTypes.STRING,
    expires: DataTypes.BIGINT,
    used: { type: DataTypes.BOOLEAN, defaultValue: false },
    ticket: DataTypes.JSON,
  });
  const Pending = db.define("pending", {
    id: { type: DataTypes.STRING, primaryKey: true },
    room: DataTypes.STRING,
    account: DataTypes.STRING,
    issuer: DataTypes.STRING,
    ticket: DataTypes.JSON,
  });
  const Event = db.define("event", {
    room: DataTypes.STRING,
    epoch: DataTypes.INTEGER,
    kind: DataTypes.STRING,
    from: DataTypes.STRING,
    to: DataTypes.STRING,
    messageId: { type: DataTypes.STRING, unique: true },
    payload: DataTypes.JSON,
  });
  const Revocation = db.define(
    "revocation",
    {
      room: DataTypes.STRING,
      account: DataTypes.STRING,
      notice: DataTypes.JSON,
    },
    { indexes: [{ unique: true, fields: ["room", "account"] }] },
  );
  const Nonce = db.define("nonce", {
    id: { type: DataTypes.STRING, primaryKey: true },
    expires: DataTypes.BIGINT,
  });
  await db.sync();
  const transient = new Map();
  let tail = Promise.resolve(); // Serialize local mutations; row locks also protect PostgreSQL across workers.
  const atomic = (fn) => {
    const next = tail.then(() => db.transaction(fn));
    tail = next.catch(() => {});
    return next;
  };
  const membership = async (room, account, t) => {
    if (!(await Member.findOne({ where: { room, account }, transaction: t })))
      fail(403, "Access denied");
  };
  const bindCredential = async (account, room, t) => {
    // Lock the credential across processes before assigning its only room.
    await Account.findByPk(account, { transaction: t, lock: t.LOCK.UPDATE });
    const existing = await Scope.findByPk(account, { transaction: t });
    const legacy = await Member.findOne({
      where: { account, room: { [Op.ne]: room } },
      transaction: t,
    });
    if ((existing && existing.room !== room) || legacy)
      fail(409, "Use a separate identity for each room");
    if (!existing) await Scope.create({ account, room }, { transaction: t });
  };
  const handler = async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader(
      "Content-Security-Policy",
      "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' blob:; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
    );
    res.setHeader(
      "Permissions-Policy",
      "camera=(), microphone=(), geolocation=()",
    );
    if (req.socket.encrypted)
      res.setHeader("Strict-Transport-Security", "max-age=31536000");
    try {
      const url = new URL(req.url, "https://localhost");
      if (!url.pathname.startsWith("/api/")) {
        if (req.method !== "GET") fail(405, "GET required");
        const path =
          url.pathname === "/"
            ? "index.html"
            : decodeURIComponent(url.pathname).slice(1);
        const file = resolve(dist, path);
        if (!file.startsWith(dist + "/")) fail(404, "Not found");
        const mime = {
          ".html": "text/html",
          ".js": "text/javascript",
          ".css": "text/css",
          ".svg": "image/svg+xml",
          ".webmanifest": "application/manifest+json",
        };
        const data = await readFile(file).catch(() => fail(404, "Not found"));
        res.setHeader(
          "Content-Type",
          mime[extname(file)] || "application/octet-stream",
        );
        res.end(data);
        return;
      }
      if (
        process.env.PUBLIC_ORIGIN &&
        req.headers.origin &&
        req.headers.origin !== process.env.PUBLIC_ORIGIN
      )
        fail(403, "Origin rejected");
      let raw = "";
      for await (const chunk of req) {
        raw += chunk;
        if (Buffer.byteLength(raw) > 12 * 1024 * 1024)
          fail(413, "Payload too large");
      }
      let body;
      try {
        body = raw ? JSON.parse(raw) : null;
      } catch {
        fail(400, "Invalid JSON");
      }
      if (
        req.method === "POST" &&
        (!body || typeof body !== "object" || Array.isArray(body))
      )
        fail(400, "JSON object required");
      const reply = await atomic(async (t) => {
        if (url.pathname === "/api/register" && req.method === "POST") {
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
          await Account.findOrCreate({
            where: { id: account },
            defaults: { pub: body.pub },
            transaction: t,
          });
          return { account };
        }
        if (url.pathname === "/api/admin/compromise" && req.method === "POST") {
          const supplied = Buffer.from(req.headers.authorization || ""),
            expected = Buffer.from(`Bearer ${adminToken || ""}`);
          if (
            !adminToken ||
            supplied.length !== expected.length ||
            !timingSafeEqual(supplied, expected)
          )
            fail(403, "Forbidden");
          const room = await Room.findByPk(body.room, {
            transaction: t,
            lock: t.LOCK.UPDATE,
          });
          if (!room) fail(404, "Room missing");
          await Event.destroy({ where: { room: room.id }, transaction: t });
          await Pending.destroy({ where: { room: room.id }, transaction: t });
          await Invite.destroy({ where: { room: room.id }, transaction: t });
          transient.delete(room.id);
          await room.update(
            { destroyed: true, epoch: room.epoch + 1 },
            { transaction: t },
          );
          return { ok: true };
        }
        let auth;
        try {
          auth = JSON.parse(
            Buffer.from(
              req.headers["x-farchat-auth"] || "",
              "base64",
            ).toString(),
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
        const account = await Account.findByPk(auth.account, {
          transaction: t,
        });
        if (
          !account ||
          !(await verify(
            account.pub,
            requestData(
              req.method,
              req.url,
              body,
              auth.account,
              auth.time,
              auth.nonce,
            ),
            auth.signature,
          ))
        )
          fail(401, "Bad signature");
        await Nonce.destroy({
          where: { expires: { [Op.lt]: Date.now() } },
          transaction: t,
        });
        if (await Nonce.findByPk(auth.account + auth.nonce, { transaction: t }))
          fail(409, "Replay");
        await Nonce.create(
          { id: auth.account + auth.nonce, expires: Date.now() + 120000 },
          { transaction: t },
        );
        const me = account.id;
        if (url.pathname === "/api/rooms") {
          if (req.method === "GET") {
            const members = await Member.findAll({
              where: { account: me },
              transaction: t,
            });
            return { rooms: members.map((m) => m.room) };
          }
          if (req.method === "POST") {
            const room = await Room.create({ id: id() }, { transaction: t });
            await bindCredential(me, room.id, t);
            await Member.create(
              { room: room.id, account: me },
              { transaction: t },
            );
            return { room: room.id, epoch: 1 };
          }
        }
        if (url.pathname === "/api/join" && req.method === "POST") {
          const invite = await Invite.findByPk(body.ticket?.data?.id, {
            transaction: t,
            lock: t.LOCK.UPDATE,
          });
          if (
            !invite ||
            invite.used ||
            Number(invite.expires) < Date.now() ||
            JSON.stringify(invite.ticket) !== JSON.stringify(body.ticket)
          )
            fail(403, "Invitation expired or already used");
          const room = await Room.findByPk(invite.room, {
            transaction: t,
            lock: t.LOCK.UPDATE,
          });
          if (room.destroyed) fail(410, "Room destroyed");
          await membership(room.id, invite.issuer, t);
          if (
            await Member.findOne({
              where: { room: room.id, account: me },
              transaction: t,
            })
          )
            fail(409, "Already a member");
          await bindCredential(me, room.id, t);
          await invite.update({ used: true }, { transaction: t });
          await Pending.create(
            {
              id: invite.id,
              room: room.id,
              account: me,
              issuer: invite.issuer,
              ticket: invite.ticket,
            },
            { transaction: t },
          );
          return { room: room.id };
        }
        const match = url.pathname.match(/^\/api\/rooms\/([\w-]+)$/);
        if (!match) fail(404, "Unknown route");
        const room = await Room.findByPk(match[1], {
          transaction: t,
          lock: t.LOCK.UPDATE,
        });
        if (!room) fail(404, "Room missing");
        const currentMember = await Member.findOne({
          where: { room: room.id, account: me },
          transaction: t,
        });
        if (!currentMember) {
          if (
            req.method === "GET" &&
            (await Pending.findOne({
              where: { room: room.id, account: me },
              transaction: t,
            }))
          )
            return { admissionPending: true, epoch: room.epoch };
          const revocation =
            req.method === "GET" &&
            (await Revocation.findOne({
              where: { room: room.id, account: me },
              transaction: t,
            }));
          if (revocation) return { revoked: true, rotation: revocation.notice };
          fail(403, "Access denied");
        }
        if (room.destroyed) return { destroyed: true, epoch: room.epoch };
        const members = await Member.findAll({
          where: { room: room.id },
          transaction: t,
        });
        if (req.method === "GET") {
          const accounts = await Account.findAll({
            where: { id: members.map((m) => m.account) },
            transaction: t,
          });
          const pending = await Pending.findAll({
            where: { room: room.id, issuer: me },
            transaction: t,
          });
          const candidates = await Account.findAll({
            where: { id: pending.map((p) => p.account) },
            transaction: t,
          });
          const after = Number(url.searchParams.get("after") || 0);
          if (!Number.isSafeInteger(after) || after < 0)
            fail(400, "Invalid cursor");
          const events = await Event.findAll({
            where: {
              room: room.id,
              id: { [Op.gt]: after },
              [Op.or]: [{ to: null }, { to: me }],
            },
            order: [["id", "ASC"]],
            limit: 100,
            transaction: t,
          });
          const latestKey = await Event.findOne({
            where: { room: room.id, epoch: room.epoch, kind: "key", to: me },
            order: [["id", "DESC"]],
            transaction: t,
          });
          const latestRotation = await Event.findOne({
            where: { room: room.id, epoch: room.epoch, kind: "rotation" },
            transaction: t,
          });
          return {
            rotation: latestRotation?.payload || null,
            key: latestKey,
            signals: (transient.get(room.id) || []).filter(
              (e) => e.expires > Date.now(),
            ),
            epoch: room.epoch,
            members: accounts.map((a) => ({ id: a.id, pub: a.pub })),
            pending: pending.map((p) => ({
              ...p.toJSON(),
              pub: candidates.find((a) => a.id === p.account)?.pub,
            })),
            events,
          };
        }
        if (req.method !== "POST") fail(405, "Unsupported method");
        const emit = async (kind, payload, to = null) =>
          Event.create(
            {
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
            },
            { transaction: t },
          );
        if (body.action === "invite") {
          const ticket = body.ticket,
            d = ticket?.data;
          if (
            !d ||
            d.v !== 1 ||
            d.room !== room.id ||
            d.issuer !== me ||
            d.epoch !== room.epoch ||
            typeof d.id !== "string" ||
            d.id.length > 100 ||
            !Number.isSafeInteger(d.expires) ||
            d.expires <= Date.now() ||
            d.expires > Date.now() + 86400000 ||
            !(await verify(account.pub, d, ticket.signature))
          )
            fail(400, "Invalid invitation");
          await Invite.create(
            { id: d.id, room: room.id, issuer: me, expires: d.expires, ticket },
            { transaction: t },
          );
          return { ok: true };
        }
        if (body.action === "approve") {
          const p = await Pending.findByPk(body.pending, {
            transaction: t,
            lock: t.LOCK.UPDATE,
          });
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
          await Member.create(
            { room: room.id, account: p.account },
            { transaction: t },
          );
          await Revocation.destroy({
            where: { room: room.id, account: p.account },
            transaction: t,
          });
          await emit("key", body.envelope, p.account);
          await Pending.destroy({
            where: { room: room.id, account: p.account },
            transaction: t,
          });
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
            if (!remaining.includes(e.context.to))
              fail(400, "Invalid recipient");
            await validateEnvelope(
              e,
              room.id,
              room.epoch + 1,
              me,
              e.context.to,
              account.pub,
            );
          }
          transient.delete(room.id);
          await room.update({ epoch: room.epoch + 1 }, { transaction: t });
          await Member.destroy({
            where: { room: room.id, account: body.exclude },
            transaction: t,
          });
          await Invite.destroy({ where: { room: room.id }, transaction: t });
          await Pending.destroy({ where: { room: room.id }, transaction: t });
          // Retain old message ciphertext, but remove recoverable old key envelopes.
          await Event.destroy({
            where: { room: room.id, kind: "key" },
            transaction: t,
          });
          for (const revoked of body.exclude)
            await Revocation.create(
              { room: room.id, account: revoked, notice: rotation },
              { transaction: t },
            );
          await emit("rotation", rotation);
          // Clients erase cached keys when observing the new epoch.
          for (const e of body.envelopes) await emit("key", e, e.context.to);
          return { epoch: room.epoch };
        }
        if (body.action === "send" || body.action === "signal") {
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
            !(await verify(
              account.pub,
              { context: c, box: p.box },
              p.signature,
            ))
          )
            fail(400, "Invalid encrypted event");
          const existing = await Event.findOne({
            where: { room: room.id, from: me, kind: "message" },
            order: [["id", "DESC"]],
            transaction: t,
          });
          if (existing?.payload.context.id === c.id)
            fail(409, "Duplicate message");
          if (body.action === "signal") {
            const queue = (transient.get(room.id) || []).filter(
              (e) => e.expires > Date.now() && e.from !== me,
            );
            queue.push({ from: me, payload: p, expires: Date.now() + 30000 });
            transient.set(room.id, queue);
            setTimeout(() => {
              const live = (transient.get(room.id) || []).filter(
                (e) => e.expires > Date.now(),
              );
              if (live.length) transient.set(room.id, live);
              else transient.delete(room.id);
            }, 30001).unref();
          } else await emit("message", p);
          return { ok: true };
        }
        fail(400, "Unknown action");
      });
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify(reply));
    } catch (error) {
      res.statusCode =
        error.status || (error.name?.includes("UniqueConstraint") ? 409 : 500);
      res.setHeader("Content-Type", "application/json");
      res.end(
        JSON.stringify({
          error:
            res.statusCode === 500 ? "Internal server error" : error.message,
        }),
      );
      if (res.statusCode === 500) console.error(error);
    }
  };
  return {
    db,
    handler,
    listen: (...args) => http.createServer(handler).listen(...args),
    listenTLS: (options, ...args) =>
      https.createServer(options, handler).listen(...args),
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
