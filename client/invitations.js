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
  const value = location.hash.startsWith("#invite=")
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
export async function parseInvitation(raw) {
  try {
    if (typeof raw !== "string" || raw.length > 65536) throw Error();
    const value = raw.trim(),
      encoded = value.includes("#invite=") ? value.split("#invite=")[1] : value;
    const ticket = JSON.parse(
      new TextDecoder().decode(C.unb64(decodeURIComponent(encoded))),
    );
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
  } catch {
    throw Error("Invalid invitation link. Ask a member for a new one.");
  }
}
