import { canonical } from "../shared/crypto.js";
const same = (a, b) => canonical(a) === canonical(b);
const security = ["credential", "epoch", "key", "members", "claiming"];
// Three-way merge: local edits against their last observed snapshot, with
// concurrent remote deletion and newer epochs taking precedence over stale data.
export function mergeVault(base, local, remote) {
  const rooms = structuredClone(remote.rooms);
  for (const id of new Set([
    ...Object.keys(base.rooms),
    ...Object.keys(local.rooms),
  ])) {
    const before = base.rooms[id],
      edited = local.rooms[id],
      latest = remote.rooms[id];
    if (!edited) {
      if (before) delete rooms[id];
      continue;
    }
    if (!latest) {
      if (!before) rooms[id] = structuredClone(edited);
      continue;
    }
    if (!same(edited.credential, latest.credential))
      throw Error(
        "Room identities changed in another window. Reload to continue.",
      );
    const merged = structuredClone(latest);
    for (const field of Object.keys(edited)) {
      if (!security.includes(field) && !same(edited[field], before?.[field]))
        merged[field] = structuredClone(edited[field]);
    }
    if (edited.inviteTokens && latest.inviteTokens)
      merged.inviteTokens = [
        ...new Set([...latest.inviteTokens, ...edited.inviteTokens]),
      ];
    if (edited.sharedTitle && latest.sharedTitle) {
      const a = edited.sharedTitle,
        b = latest.sharedTitle;
      merged.sharedTitle =
        a.epoch > b.epoch || (a.epoch === b.epoch && a.sequence > b.sequence)
          ? structuredClone(a)
          : structuredClone(b);
    }
    const localSecurity = Object.fromEntries(
      security.map((field) => [field, edited[field]]),
    );
    const remoteSecurity = Object.fromEntries(
      security.map((field) => [field, latest[field]]),
    );
    const priorSecurity =
      before &&
      Object.fromEntries(security.map((field) => [field, before[field]]));
    if (
      edited.epoch > latest.epoch ||
      (edited.epoch === latest.epoch && same(remoteSecurity, priorSecurity))
    )
      Object.assign(merged, localSecurity);
    else if (edited.epoch === latest.epoch) {
      if (!latest.key && edited.key) {
        merged.key = edited.key;
        merged.members = structuredClone(edited.members);
      }
      merged.claiming = Boolean(latest.claiming && edited.claiming);
    }
    rooms[id] = merged;
  }
  return { rooms };
}
