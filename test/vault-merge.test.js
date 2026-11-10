import { test } from "node:test";
import assert from "node:assert/strict";
import { mergeVault } from "../client/vault-merge.js";
const room = (title = "Room") => ({
  title,
  epoch: 1,
  key: "old",
  credential: { account: "same" },
  members: { same: {} },
  claiming: false,
  ownProfile: null,
});
const copy = structuredClone;
test("two windows merge independent additions and edits without losing a newer key", () => {
  const base = { rooms: { first: room() } },
    local = copy(base),
    remote = copy(base);
  local.rooms.first.inviteTokens = ["local-token"];
  remote.rooms.first.inviteTokens = ["remote-token"];
  local.rooms.second = room("Second");
  remote.rooms.third = room("Third");
  local.rooms.first.title = "Renamed here";
  Object.assign(remote.rooms.first, {
    epoch: 2,
    key: "new",
    members: { same: {}, retained: {} },
  });
  const merged = mergeVault(base, local, remote);
  assert.deepEqual(Object.keys(merged.rooms).sort(), [
    "first",
    "second",
    "third",
  ]);
  assert.equal(merged.rooms.first.title, "Renamed here");
  assert.equal(merged.rooms.first.key, "new");
  assert.equal(merged.rooms.first.epoch, 2);
  assert.deepEqual(merged.rooms.first.inviteTokens.sort(), [
    "local-token",
    "remote-token",
  ]);
  assert.deepEqual(merged.rooms.first.members, remote.rooms.first.members);
  assert.deepEqual(base.rooms.first, room());
});
test("stale windows cannot restore removed chats or undo an acknowledged admission", () => {
  const base = { rooms: { first: room() } },
    local = copy(base);
  local.rooms.first.title = "Stale edit";
  assert.deepEqual(mergeVault(base, local, { rooms: {} }), { rooms: {} });
  assert.deepEqual(mergeVault(base, { rooms: {} }, local), { rooms: {} });
  base.rooms.first.claiming = true;
  const pending = copy(base),
    accepted = copy(base);
  accepted.rooms.first.claiming = false;
  assert.equal(mergeVault(base, pending, accepted).rooms.first.claiming, false);
  assert.throws(
    () =>
      mergeVault(
        base,
        {
          rooms: { first: { ...room(), credential: { account: "different" } } },
        },
        base,
      ),
    /identities changed/,
  );
});
