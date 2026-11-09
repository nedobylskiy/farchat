import { Sequelize, DataTypes, Op } from "sequelize";
export async function createSequelizeStore({ database, storage }) {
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
  const InviteToken = db.define(
    "inviteToken",
    {
      token: { type: DataTypes.STRING, primaryKey: true },
      invite: { type: DataTypes.STRING, unique: true, allowNull: false },
      room: { type: DataTypes.STRING, allowNull: false },
    },
    { indexes: [{ fields: ["room"] }] },
  );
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
  let tail = Promise.resolve();
  const plain = (value) => value?.toJSON() || null;
  const list = (values) => values.map(plain);
  const store = {
    db,
    atomic(fn) {
      const run = async () => {
        const effects = [];
        const result = await db.transaction(async (transaction) => {
          const options = { transaction };
          const t = {
            afterCommit: (effect) => effects.push(effect),
            getAccount: async (id) =>
              plain(await Account.findByPk(id, options)),
            getAccounts: async (ids) =>
              list(await Account.findAll({ where: { id: ids }, ...options })),
            putAccount: (id, pub) =>
              Account.findOrCreate({
                where: { id },
                defaults: { pub },
                ...options,
              }),
            getScope: async (account) => {
              await Account.findByPk(account, {
                ...options,
                lock: transaction.LOCK.UPDATE,
              });
              return plain(await Scope.findByPk(account, options));
            },
            putScope: (account, room) =>
              Scope.create({ account, room }, options),
            hasOtherMembership: async (account, room) =>
              !!(await Member.findOne({
                where: { account, room: { [Op.ne]: room } },
                ...options,
              })),
            getRoom: async (id) =>
              plain(
                await Room.findByPk(id, {
                  ...options,
                  lock: transaction.LOCK.UPDATE,
                }),
              ),
            createRoom: async (id) => {
              await Room.create({ id }, options);
              return { id, epoch: 1, destroyed: false };
            },
            updateRoom: (id, patch) =>
              Room.update(patch, { where: { id }, ...options }),
            isMember: async (room, account) =>
              !!(await Member.findOne({
                where: { room, account },
                ...options,
              })),
            getMembers: async (room) =>
              list(await Member.findAll({ where: { room }, ...options })),
            getMemberships: async (account) =>
              list(await Member.findAll({ where: { account }, ...options })),
            addMember: (room, account) =>
              Member.create({ room, account }, options),
            removeMembers: (room, account) =>
              Member.destroy({ where: { room, account }, ...options }),
            getInvite: async (id) =>
              id
                ? plain(
                    await Invite.findByPk(id, {
                      ...options,
                      lock: transaction.LOCK.UPDATE,
                    }),
                  )
                : null,
            getInviteToken: async (token) =>
              plain(await InviteToken.findByPk(token, options)),
            addInvite: async (data) => {
              await Invite.create(data, options);
              await InviteToken.create(
                { token: data.token, invite: data.id, room: data.room },
                options,
              );
            },
            useInvite: (id) =>
              Invite.update({ used: true }, { where: { id }, ...options }),
            deleteInvites: async (room) => {
              await InviteToken.destroy({ where: { room }, ...options });
              await Invite.destroy({ where: { room }, ...options });
            },
            getPending: async (id) =>
              id
                ? plain(
                    await Pending.findByPk(id, {
                      ...options,
                      lock: transaction.LOCK.UPDATE,
                    }),
                  )
                : null,
            hasPending: async (room, account) =>
              !!(await Pending.findOne({
                where: { room, account },
                ...options,
              })),
            getPendingForIssuer: async (room, issuer) =>
              list(
                await Pending.findAll({ where: { room, issuer }, ...options }),
              ),
            addPending: (data) => Pending.create(data, options),
            deletePending: (room, account) =>
              Pending.destroy({
                where: { room, ...(account === undefined ? {} : { account }) },
                ...options,
              }),
            getRevocation: async (room, account) =>
              plain(
                await Revocation.findOne({
                  where: { room, account },
                  ...options,
                }),
              ),
            addRevocation: (room, account, notice) =>
              Revocation.create({ room, account, notice }, options),
            deleteRevocation: (room, account) =>
              Revocation.destroy({ where: { room, account }, ...options }),
            hasNonce: async (id) => !!(await Nonce.findByPk(id, options)),
            putNonce: (id, expires) => Nonce.create({ id, expires }, options),
            pruneNonces: (now) =>
              Nonce.destroy({
                where: { expires: { [Op.lt]: now } },
                ...options,
              }),
            getEvents: async (room, after, to) =>
              list(
                await Event.findAll({
                  where: {
                    room,
                    id: { [Op.gt]: after },
                    [Op.or]: [{ to: null }, { to }],
                  },
                  order: [["id", "ASC"]],
                  limit: 100,
                  ...options,
                }),
              ),
            latestEvent: async (room, kind, epoch, to) =>
              plain(
                await Event.findOne({
                  where: {
                    room,
                    kind,
                    epoch,
                    ...(to === undefined ? {} : { to }),
                  },
                  order: [["id", "DESC"]],
                  ...options,
                }),
              ),
            addEvent: (data) => Event.create(data, options),
            deleteEvents: (room, kind) =>
              Event.destroy({
                where: { room, ...(kind === undefined ? {} : { kind }) },
                ...options,
              }),
          };
          return fn(t);
        });
        for (const effect of effects) effect();
        return result;
      };
      const next = tail.then(run);
      tail = next.catch(() => {});
      return next;
    },
  };
  return store;
}
