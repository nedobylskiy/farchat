import { fingerprint } from "./crypto.js";
// A 256-bit commitment to the complete signed ticket, not just its random ID.
export async function invitationToken(ticket) {
  return (await fingerprint(ticket))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");
}
