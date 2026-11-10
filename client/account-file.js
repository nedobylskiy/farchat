import * as C from "../shared/crypto.js";

export const MAX_ACCOUNT_FILE_BYTES = 16 * 1024 * 1024;
const record = (value) =>
  value && typeof value === "object" && !Array.isArray(value);
function binary(value, length) {
  if (typeof value !== "string" || !/^[A-Za-z0-9+/]*={0,2}$/.test(value))
    throw Error();
  const bytes = C.unb64(value);
  if (bytes.length !== length) throw Error();
}
export function parseAccountFile(text) {
  try {
    if (
      typeof text !== "string" ||
      C.enc.encode(text).length > MAX_ACCOUNT_FILE_BYTES
    )
      throw Error();
    const file = JSON.parse(text);
    if (
      file.format !== "farchat-account" ||
      file.version !== 1 ||
      file.kdf !== "PBKDF2-SHA256-600000" ||
      !record(file.vault) ||
      !record(file.vault.box)
    )
      throw Error();
    binary(file.vault.salt, 16);
    binary(file.vault.box.nonce, 12);
    const cipher = file.vault.box.cipher;
    if (
      typeof cipher !== "string" ||
      !/^[A-Za-z0-9+/]+={0,2}$/.test(cipher) ||
      C.unb64(cipher).length < 16
    )
      throw Error();
    return {
      salt: file.vault.salt,
      box: { nonce: file.vault.box.nonce, cipher },
    };
  } catch {
    throw Error("Invalid or unsupported FarChat account file.");
  }
}
export function accountFile(vault) {
  const text = JSON.stringify({
    format: "farchat-account",
    version: 1,
    kdf: "PBKDF2-SHA256-600000",
    vault,
  });
  parseAccountFile(text);
  return text;
}
export async function openAccountFile(vault, password) {
  let key, value;
  try {
    key = await C.passwordKey(password, C.unb64(vault.salt));
    value = await C.decrypt(key, vault.box, { vault: 1 });
  } catch {
    throw Error(
      "Unable to open this account file. Check its password; the file may be damaged.",
    );
  }
  try {
    if (
      !record(value) ||
      !record(value.state) ||
      !record(value.state.rooms) ||
      Object.keys(value.state.rooms).length > 1000
    )
      throw Error();
    // Import only durable fields. Never trust cached messages or remote profiles.
    const rooms = Object.create(null);
    for (const [id, room] of Object.entries(value.state.rooms)) {
      if (!/^[-_A-Za-z0-9]{1,100}$/.test(id) || !record(room)) throw Error();
      const credential =
        room.credential ||
        (value.who && {
          identity: value.who,
          account: await C.fingerprint(value.who.pub),
        });
      if (
        !record(credential) ||
        !record(credential.identity) ||
        !record(credential.identity.pub)
      )
        throw Error();
      const who = credential.identity;
      binary(who.pub.sign, 32);
      binary(who.pub.dh, 32);
      binary(who.pub.kem, 1184);
      binary(who.pub.pq, 1952);
      binary(who.sign, 48);
      binary(who.dh, 48);
      binary(who.kem, 2400);
      binary(who.pq, 4032);
      if (credential.account !== (await C.fingerprint(who.pub))) throw Error();
      const proof = { accountFile: id };
      if (!(await C.verify(who.pub, proof, await C.sign(who, proof))))
        throw Error();
      if (
        !Number.isSafeInteger(room.epoch) ||
        room.epoch < 1 ||
        !record(room.members)
      )
        throw Error();
      if (Object.keys(room.members).length > 1000) throw Error();
      for (const [account, pub] of Object.entries(room.members)) {
        if (!record(pub) || account !== (await C.fingerprint(pub)))
          throw Error();
        binary(pub.sign, 32);
        binary(pub.dh, 32);
        binary(pub.kem, 1184);
        binary(pub.pq, 1952);
      }
      if (
        room.ownProfile != null &&
        (!record(room.ownProfile) ||
          typeof room.ownProfile.nickname !== "string" ||
          room.ownProfile.nickname.length > 60 ||
          typeof room.ownProfile.description !== "string" ||
          room.ownProfile.description.length > 500)
      )
        throw Error();
      if (room.key !== null && room.key !== undefined) binary(room.key, 32);
      if (
        room.title !== undefined &&
        (typeof room.title !== "string" || room.title.length > 80)
      )
        throw Error();
      rooms[id] = {
        title: room.title || "",
        credential,
        epoch: room.epoch,
        key: room.key || null,
        members: room.members,
        claiming: Boolean(room.claiming),
        sharedTitle:
          room.sharedTitle &&
          typeof room.sharedTitle.title === "string" &&
          room.sharedTitle.title.length <= 80 &&
          Number.isSafeInteger(room.sharedTitle.epoch) &&
          Number.isSafeInteger(room.sharedTitle.sequence)
            ? room.sharedTitle
            : null,
        ownProfile: room.ownProfile || null,
        inviteTokens: Array.isArray(room.inviteTokens)
          ? room.inviteTokens.filter(
              (token) =>
                typeof token === "string" && /^[-_A-Za-z0-9]{43}$/.test(token),
            )
          : [],
        cursor: 0,
        messages: [],
        profiles: {},
      };
    }
    return { key, state: { rooms } };
  } catch {
    throw Error("This account file contains invalid account data.");
  }
}
