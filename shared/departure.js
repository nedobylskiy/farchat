import { fingerprint, canonical, verify } from "./crypto.js";
export async function verifyDeparture(
  notice,
  { room, epoch, account, members = {} },
) {
  const d = notice?.data;
  if (
    d?.v !== 1 ||
    d.type !== "leave" ||
    d.room !== room ||
    !Number.isSafeInteger(d.epoch) ||
    d.epoch < 1 ||
    (epoch !== undefined && d.epoch !== epoch) ||
    (account !== undefined && d.from !== account) ||
    (await fingerprint(notice.pub)) !== d.from ||
    (members[d.from] && canonical(members[d.from]) !== canonical(notice.pub)) ||
    !(await verify(notice.pub, d, notice.signature))
  )
    throw Error("Invalid departure notice");
  return d;
}
