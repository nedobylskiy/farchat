import * as C from "../shared/crypto.js";
const url64 = (bytes) =>
  C.b64(bytes).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
const context = (data) => ({
  v: 1,
  purpose: "invite-nickname",
  room: data.room,
  invite: data.id,
});
export async function sealInviteNickname(data, nickname) {
  const key = C.random();
  const name = nickname.trim().replace(/\s+/g, " ").slice(0, 60);
  return {
    box: await C.encrypt(key, { nickname: name }, context(data)),
    secret: url64(key),
  };
}
export async function openInviteNickname(raw, ticket) {
  if (!ticket.data.nickname) return null;
  const value = raw.trim().includes("#i=")
    ? raw.trim().split("#i=")[1]
    : raw.trim().replace(/^i:/, "");
  const secret = value.split(".")[1];
  try {
    if (!/^[-_A-Za-z0-9]{43}$/.test(secret)) throw Error();
    const key = C.unb64(secret.replaceAll("-", "+").replaceAll("_", "/"));
    const value = await C.decrypt(
      key,
      ticket.data.nickname,
      context(ticket.data),
    );
    if (
      typeof value.nickname !== "string" ||
      !value.nickname.trim() ||
      value.nickname.length > 60
    )
      throw Error();
    return value.nickname;
  } catch {
    throw Error(
      "The nickname in this invitation could not be opened. Ask for the complete link.",
    );
  }
}
