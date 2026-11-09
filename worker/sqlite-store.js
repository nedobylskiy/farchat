// Cloudflare Durable Object SQLite. No native modules or Sequelize in this bundle.
// Reads occur while the caller serializes requests. All writes are staged until
// validation succeeds, then committed in one synchronous SQL transaction.
export function createSQLiteStore(storage) {
  const sql = storage.sql;
  const schemas = [
    "CREATE TABLE IF NOT EXISTS blobs (id TEXT NOT NULL, part INTEGER NOT NULL, data TEXT NOT NULL, PRIMARY KEY(id,part))",
    "CREATE TABLE IF NOT EXISTS accounts (id TEXT PRIMARY KEY, pub TEXT NOT NULL)",
    "CREATE TABLE IF NOT EXISTS scopes (account TEXT PRIMARY KEY, room TEXT NOT NULL)",
    "CREATE TABLE IF NOT EXISTS rooms (id TEXT PRIMARY KEY, epoch INTEGER NOT NULL, destroyed INTEGER NOT NULL DEFAULT 0)",
    "CREATE TABLE IF NOT EXISTS members (room TEXT NOT NULL, account TEXT NOT NULL, PRIMARY KEY(room,account))",
    "CREATE INDEX IF NOT EXISTS members_account ON members(account)",
    "CREATE TABLE IF NOT EXISTS invites (id TEXT PRIMARY KEY, room TEXT NOT NULL, issuer TEXT NOT NULL, expires INTEGER NOT NULL, used INTEGER NOT NULL DEFAULT 0, ticket TEXT NOT NULL)",
    "CREATE INDEX IF NOT EXISTS invites_room ON invites(room)",
    "CREATE TABLE IF NOT EXISTS invite_tokens(token TEXT PRIMARY KEY,invite TEXT UNIQUE NOT NULL,room TEXT NOT NULL)",
    "CREATE INDEX IF NOT EXISTS invite_tokens_room ON invite_tokens(room)",
    "CREATE TABLE IF NOT EXISTS pending (id TEXT PRIMARY KEY, room TEXT NOT NULL, account TEXT NOT NULL, issuer TEXT NOT NULL, ticket TEXT NOT NULL)",
    "CREATE INDEX IF NOT EXISTS pending_room ON pending(room,issuer)",
    "CREATE TABLE IF NOT EXISTS revocations (room TEXT NOT NULL, account TEXT NOT NULL, notice TEXT NOT NULL, PRIMARY KEY(room,account))",
    "CREATE TABLE IF NOT EXISTS nonces (id TEXT PRIMARY KEY, expires INTEGER NOT NULL)",
    "CREATE INDEX IF NOT EXISTS nonces_expiry ON nonces(expires)",
    "CREATE TABLE IF NOT EXISTS events (id INTEGER PRIMARY KEY AUTOINCREMENT, room TEXT NOT NULL, epoch INTEGER NOT NULL, kind TEXT NOT NULL, sender TEXT NOT NULL, recipient TEXT, message_id TEXT UNIQUE, payload TEXT NOT NULL)",
    "CREATE INDEX IF NOT EXISTS events_room ON events(room,id)",
    "CREATE INDEX IF NOT EXISTS events_latest ON events(room,kind,epoch,recipient,id)",
  ];
  storage.transactionSync(() => {
    for (const schema of schemas) sql.exec(schema);
  });
  const all = (query, ...args) => sql.exec(query, ...args).toArray();
  const one = (query, ...args) => all(query, ...args)[0] || null;
  function putBlob(data) {
    const id = crypto.randomUUID(),
      text = JSON.stringify(data);
    for (
      let part = 0, offset = 0;
      offset < text.length;
      part++, offset += 128 * 1024
    )
      sql.exec(
        "INSERT INTO blobs(id,part,data) VALUES(?,?,?)",
        id,
        part,
        text.slice(offset, offset + 128 * 1024),
      );
    return id;
  }
  const readBlob = (id) =>
    JSON.parse(
      all("SELECT data FROM blobs WHERE id=? ORDER BY part", id)
        .map((p) => p.data)
        .join(""),
    );
  const hydrate = (row, field) =>
    row ? { ...row, [field]: readBlob(row[field]) } : null;
  const event = (row) => {
    if (!row) return null;
    const { sender, recipient, message_id, ...rest } = hydrate(row, "payload");
    return { ...rest, from: sender, to: recipient, messageId: message_id };
  };
  function remove(table, where, args, blobField) {
    if (blobField)
      sql.exec(
        `DELETE FROM blobs WHERE id IN (SELECT ${blobField} FROM ${table} WHERE ${where})`,
        ...args,
      );
    sql.exec(`DELETE FROM ${table} WHERE ${where}`, ...args);
  }
  return {
    async atomic(fn) {
      const writes = [],
        effects = [],
        stage = (operation) => {
          writes.push(operation);
        };
      const t = {
        afterCommit: (effect) => effects.push(effect),
        getAccount: (id) =>
          hydrate(one("SELECT * FROM accounts WHERE id=?", id), "pub"),
        getAccounts: (ids) =>
          ids
            .map((id) =>
              hydrate(one("SELECT * FROM accounts WHERE id=?", id), "pub"),
            )
            .filter(Boolean),
        putAccount: (id, pub) =>
          stage(() => {
            if (!one("SELECT id FROM accounts WHERE id=?", id))
              sql.exec(
                "INSERT INTO accounts(id,pub) VALUES(?,?)",
                id,
                putBlob(pub),
              );
          }),
        getScope: (account) =>
          one("SELECT * FROM scopes WHERE account=?", account),
        putScope: (account, room) =>
          stage(() =>
            sql.exec(
              "INSERT INTO scopes(account,room) VALUES(?,?)",
              account,
              room,
            ),
          ),
        hasOtherMembership: (account, room) =>
          !!one(
            "SELECT account FROM members WHERE account=? AND room<>? LIMIT 1",
            account,
            room,
          ),
        getRoom: (id) => one("SELECT * FROM rooms WHERE id=?", id),
        createRoom: (id) => {
          stage(() => sql.exec("INSERT INTO rooms(id,epoch) VALUES(?,1)", id));
          return { id, epoch: 1, destroyed: false };
        },
        updateRoom: (id, patch) =>
          stage(() => {
            if (patch.destroyed !== undefined)
              sql.exec(
                "UPDATE rooms SET epoch=?,destroyed=? WHERE id=?",
                patch.epoch,
                patch.destroyed ? 1 : 0,
                id,
              );
            else
              sql.exec("UPDATE rooms SET epoch=? WHERE id=?", patch.epoch, id);
          }),
        isMember: (room, account) =>
          !!one(
            "SELECT account FROM members WHERE room=? AND account=?",
            room,
            account,
          ),
        getMembers: (room) => all("SELECT * FROM members WHERE room=?", room),
        getMemberships: (account) =>
          all("SELECT * FROM members WHERE account=?", account),
        addMember: (room, account) =>
          stage(() =>
            sql.exec(
              "INSERT INTO members(room,account) VALUES(?,?)",
              room,
              account,
            ),
          ),
        removeMembers: (room, accounts) =>
          stage(() => {
            for (const account of accounts)
              sql.exec(
                "DELETE FROM members WHERE room=? AND account=?",
                room,
                account,
              );
          }),
        getInvite: (id) =>
          id
            ? hydrate(one("SELECT * FROM invites WHERE id=?", id), "ticket")
            : null,
        getInviteToken: (token) =>
          one("SELECT * FROM invite_tokens WHERE token=?", token),
        addInvite: (d) =>
          stage(() => {
            sql.exec(
              "INSERT INTO invites(id,room,issuer,expires,ticket) VALUES(?,?,?,?,?)",
              d.id,
              d.room,
              d.issuer,
              d.expires,
              putBlob(d.ticket),
            );
            sql.exec(
              "INSERT INTO invite_tokens(token,invite,room) VALUES(?,?,?)",
              d.token,
              d.id,
              d.room,
            );
          }),
        useInvite: (id) =>
          stage(() => sql.exec("UPDATE invites SET used=1 WHERE id=?", id)),
        deleteInvites: (room) =>
          stage(() => {
            sql.exec("DELETE FROM invite_tokens WHERE room=?", room);
            remove("invites", "room=?", [room], "ticket");
          }),
        getPending: (id) =>
          id
            ? hydrate(one("SELECT * FROM pending WHERE id=?", id), "ticket")
            : null,
        hasPending: (room, account) =>
          !!one(
            "SELECT id FROM pending WHERE room=? AND account=? LIMIT 1",
            room,
            account,
          ),
        getPendingForIssuer: (room, issuer) =>
          all(
            "SELECT * FROM pending WHERE room=? AND issuer=?",
            room,
            issuer,
          ).map((r) => hydrate(r, "ticket")),
        addPending: (d) =>
          stage(() =>
            sql.exec(
              "INSERT INTO pending(id,room,account,issuer,ticket) VALUES(?,?,?,?,?)",
              d.id,
              d.room,
              d.account,
              d.issuer,
              putBlob(d.ticket),
            ),
          ),
        deletePending: (room, account) =>
          stage(() =>
            remove(
              "pending",
              account === undefined ? "room=?" : "room=? AND account=?",
              account === undefined ? [room] : [room, account],
              "ticket",
            ),
          ),
        getRevocation: (room, account) =>
          hydrate(
            one(
              "SELECT * FROM revocations WHERE room=? AND account=?",
              room,
              account,
            ),
            "notice",
          ),
        addRevocation: (room, account, notice) =>
          stage(() =>
            sql.exec(
              "INSERT INTO revocations(room,account,notice) VALUES(?,?,?)",
              room,
              account,
              putBlob(notice),
            ),
          ),
        deleteRevocation: (room, account) =>
          stage(() =>
            remove(
              "revocations",
              "room=? AND account=?",
              [room, account],
              "notice",
            ),
          ),
        hasNonce: (id) =>
          !!one(
            "SELECT id FROM nonces WHERE id=? AND expires>=?",
            id,
            Date.now(),
          ),
        putNonce: (id, expires) =>
          stage(() =>
            sql.exec("INSERT INTO nonces(id,expires) VALUES(?,?)", id, expires),
          ),
        pruneNonces: (now) =>
          stage(() => sql.exec("DELETE FROM nonces WHERE expires<?", now)),
        getEvents: (room, after, to) => {
          const result = [];
          let size = 0;
          for (const row of all(
            "SELECT e.*, (SELECT sum(length(data)) FROM blobs WHERE id=e.payload) AS payload_size FROM events e WHERE room=? AND id>? AND (recipient IS NULL OR recipient=?) ORDER BY id LIMIT 100",
            room,
            after,
            to,
          )) {
            const { payload_size, ...metadata } = row;
            const bytes = payload_size + 256;
            if (result.length && size + bytes > 8 * 1024 * 1024) break;
            result.push(event(metadata));
            size += bytes;
          }
          return result;
        },
        latestEvent: (room, kind, epoch, to) =>
          event(
            to === undefined
              ? one(
                  "SELECT * FROM events WHERE room=? AND kind=? AND epoch=? ORDER BY id DESC LIMIT 1",
                  room,
                  kind,
                  epoch,
                )
              : one(
                  "SELECT * FROM events WHERE room=? AND kind=? AND epoch=? AND recipient=? ORDER BY id DESC LIMIT 1",
                  room,
                  kind,
                  epoch,
                  to,
                ),
          ),
        addEvent: (d) =>
          stage(() =>
            sql.exec(
              "INSERT INTO events(room,epoch,kind,sender,recipient,message_id,payload) VALUES(?,?,?,?,?,?,?)",
              d.room,
              d.epoch,
              d.kind,
              d.from,
              d.to,
              d.messageId,
              putBlob(d.payload),
            ),
          ),
        deleteEvents: (room, kind) =>
          stage(() =>
            remove(
              "events",
              kind === undefined ? "room=?" : "room=? AND kind=?",
              kind === undefined ? [room] : [room, kind],
              "payload",
            ),
          ),
      };
      const result = await fn(t);
      storage.transactionSync(() => {
        for (const write of writes) write();
      });
      for (const effect of effects) effect();
      return result;
    },
  };
}
