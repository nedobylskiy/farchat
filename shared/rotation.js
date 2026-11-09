import { fingerprint, canonical, verify } from "./crypto.js";
// The notice contains no key envelopes and is safe to deliver to revoked members.
export async function verifyRotation(
  notice,
  { room, epoch, account, revoked = false, members = {} },
) {
  const d = notice?.data;
  if (
    d?.v !== 1 ||
    d.type !== "rotation" ||
    d.room !== room ||
    !Number.isSafeInteger(d.epoch) ||
    d.epoch < 2 ||
    (epoch !== undefined && d.epoch !== epoch) ||
    !Array.isArray(d.exclude) ||
    (revoked && !d.exclude.includes(account)) ||
    (await fingerprint(notice.pub)) !== d.from ||
    (members[d.from] && canonical(members[d.from]) !== canonical(notice.pub)) ||
    !(await verify(notice.pub, d, notice.signature))
  )
    throw Error("Неверное уведомление о ротации");
  return d;
}
