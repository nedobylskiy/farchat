import { invitationToken } from "../shared/invitation-token.js";
import * as C from "../shared/crypto.js";
// Keep a pending bearer capability only in this tab's history until admission.
// The address bar and HTTP requests never include the invitation fragment.
export function rememberInvitation(value) {
  history.replaceState(
    { ...history.state, pendingInvite: value },
    "",
    location.pathname + location.search,
  );
}
export function readInvitation() {
  const value = location.hash.startsWith("#i=")
    ? "i:" + location.hash.slice(3)
    : location.hash.startsWith("#invite=")
      ? location.hash.slice(8)
      : history.state?.pendingInvite;
  if (typeof value !== "string" || !value) return null;
  rememberInvitation(value);
  return value;
}
export function forgetInvitation() {
  const { pendingInvite, ...rest } = history.state || {};
  history.replaceState(rest, "", location.pathname + location.search);
}
export function shortInvitationToken(raw) {
  if (typeof raw !== "string") return null;
  const value = raw.trim();
  const token = value.includes("#i=")
    ? value.split("#i=")[1]
    : value.startsWith("i:")
      ? value.slice(2)
      : value;
  return /^[-_A-Za-z0-9]{43}(\.[-_A-Za-z0-9]{43})?$/.test(token)
    ? token.split(".")[0]
    : null;
}
export async function parseInvitation(raw, resolve) {
  try {
    if (typeof raw !== "string" || raw.length > 65536) throw Error();
    const token = shortInvitationToken(raw);
    let ticket;
    if (token) {
      if (!resolve) throw Error("An invitation resolver is required");
      ticket = await resolve(token);
      if ((await invitationToken(ticket)) !== token)
        throw Error("Invitation commitment mismatch");
    } else {
      const value = raw.trim(),
        encoded = value.includes("#invite=")
          ? value.split("#invite=")[1]
          : value;
      ticket = JSON.parse(
        new TextDecoder().decode(C.unb64(decodeURIComponent(encoded))),
      );
    }
    if (JSON.stringify(ticket).length > 30000) throw Error();
    const d = ticket?.data;
    if (
      d?.v !== 1 ||
      typeof d.id !== "string" ||
      !/^[-\w]{1,100}$/.test(d.id) ||
      typeof d.room !== "string" ||
      !/^[-\w]{1,100}$/.test(d.room) ||
      !Number.isSafeInteger(d.expires) ||
      (await C.fingerprint(ticket.pub)) !== d.issuer ||
      !(await C.verify(ticket.pub, d, ticket.signature))
    )
      throw Error();
    return ticket;
  } catch (error) {
    if (error.status) throw error;
    throw Error(
      "Invalid invitation link or signature. Ask a member for a new one.",
    );
  }
}
