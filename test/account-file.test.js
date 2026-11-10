import { test } from "node:test";
import assert from "node:assert/strict";
import * as C from "../shared/crypto.js";
import {
  accountFile,
  parseAccountFile,
  openAccountFile,
  MAX_ACCOUNT_FILE_BYTES,
} from "../client/account-file.js";

test("account files encrypt room identities and restore only validated durable fields", async () => {
  const who = await C.identity(),
    account = await C.fingerprint(who.pub),
    room = C.id();
  const password = "a private backup password",
    salt = C.random(16),
    key = await C.passwordKey(password, salt);
  const state = {
    rooms: {
      [room]: {
        title: "My private room",
        credential: { identity: who, account },
        epoch: 3,
        key: C.b64(C.random()),
        members: { [account]: who.pub },
        ownProfile: {
          nickname: "Happy Elephant",
          description: "Private description",
        },
        inviteTokens: ["A".repeat(43)],
        messages: [{ text: "never import cached plaintext" }],
        profiles: { remote: {} },
      },
    },
  };
  async function file(value) {
    return {
      salt: C.b64(salt),
      box: await C.encrypt(key, value, { vault: 1 }),
    };
  }
  const vault = await file({ state }),
    text = accountFile(vault);
  for (const secret of [
    password,
    "My private room",
    "Happy Elephant",
    who.sign,
    who.pq,
    state.rooms[room].key,
  ])
    assert.equal(text.includes(secret), false);
  const parsed = parseAccountFile(text),
    restored = await openAccountFile(parsed, password);
  assert.deepEqual(
    restored.state.rooms[room].credential,
    state.rooms[room].credential,
  );
  assert.equal(restored.state.rooms[room].key, state.rooms[room].key);
  assert.deepEqual(
    restored.state.rooms[room].ownProfile,
    state.rooms[room].ownProfile,
  );
  assert.deepEqual(restored.state.rooms[room].messages, []);
  assert.deepEqual(restored.state.rooms[room].profiles, {});
  await assert.rejects(
    () => openAccountFile(parsed, "wrong password"),
    /password/,
  );
  const damaged = structuredClone(parsed);
  damaged.box.cipher =
    (damaged.box.cipher[0] === "A" ? "B" : "A") + damaged.box.cipher.slice(1);
  await assert.rejects(() => openAccountFile(damaged, password), /damaged/);
  assert.throws(
    () => parseAccountFile(text.replace('"version":1', '"version":2')),
    /unsupported/,
  );
  assert.throws(
    () => parseAccountFile("x".repeat(MAX_ACCOUNT_FILE_BYTES + 1)),
    /unsupported/,
  );
  const bad = structuredClone(state);
  bad.rooms[room].credential.account = "wrong account";
  await assert.rejects(
    async () => openAccountFile(await file({ state: bad }), password),
    /invalid account data/,
  );
  const legacy = structuredClone(state);
  delete legacy.rooms[room].credential;
  const migrated = await openAccountFile(
    await file({ who, state: legacy }),
    password,
  );
  assert.equal(migrated.state.rooms[room].credential.account, account);
});
