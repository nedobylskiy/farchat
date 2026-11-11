import { requestJSON } from "./request.js";
import {
  STICKERS,
  STICKER_PACK,
  StickerImage,
  findSticker,
} from "./stickers.js";
import { stickerEmojiCount } from "./emoji.js";
import {
  deviceUnlockAvailable,
  enableDeviceUnlock,
  openDeviceUnlock,
} from "./device-unlock.js";
import { sealInviteNickname, openInviteNickname } from "./invite-nickname.js";
import { mergeVault } from "./vault-merge.js";
import { messageQuote, ReplyQuote } from "./replies.js";
import { VoiceRecorder, VoiceMessage } from "./voice.js";
import {
  accountFile,
  parseAccountFile,
  openAccountFile,
  MAX_ACCOUNT_FILE_BYTES,
} from "./account-file.js";
import { invitationToken } from "../shared/invitation-token.js";
import { h, render } from "preact";
import { useState, useEffect, useLayoutEffect, useRef } from "preact/hooks";
import htm from "htm";
import * as C from "../shared/crypto.js";
import * as storage from "./storage.js";
import { verifyDeparture } from "../shared/departure.js";
import { INVITATION_LIFETIME_MS } from "../shared/policy.js";
import { verifyRotation } from "../shared/rotation.js";
import "./style.css";
import {
  readInvitation,
  rememberInvitation,
  forgetInvitation,
  parseInvitation,
  shortInvitationToken,
} from "./invitations.js";
import { Avatar, Icon, roomTitle, memberName } from "./ui.js";
const html = htm.bind(h);
const deviceSession = C.id();
let legacyIdentity,
  vaultKey,
  persistedSalt = null,
  salt,
  state = { rooms: {} },
  activeRoom = "",
  busy = false;
let redraw = () => {};
let incoming = readInvitation();
let joining = null;
let vaultBase = { rooms: {} },
  vaultNonce = null,
  vaultQueue = Promise.resolve();
function durableState(source = state) {
  return {
    rooms: Object.fromEntries(
      Object.entries(source.rooms).map(([id, r]) => [
        id,
        {
          title: r.title || roomTitle(id, r),
          sharedTitle: r.sharedTitle || null,
          ownProfile: r.ownProfile || null,
          claiming: Boolean(r.claiming),
          inviteTokens: r.inviteTokens || [],
          credential: r.credential,
          epoch: r.epoch,
          key: r.key,
          members: r.members,
          cursor: 0,
          messages: [],
        },
      ]),
    ),
  };
}
function queueVault(task) {
  const result = vaultQueue.then(task);
  vaultQueue = result.catch(() => {});
  return result;
}
function applyVault(durable) {
  state.rooms = Object.fromEntries(
    Object.entries(durable.rooms).map(([id, room]) => {
      const old = state.rooms[id];
      if (!old) return [id, { ...room, cursor: 0, messages: [], profiles: {} }];
      const changedKey = old.epoch !== room.epoch || old.key !== room.key;
      Object.assign(old, room, { cursor: old.cursor, messages: old.messages });
      if (changedKey)
        Object.assign(old, {
          cursor: 0,
          messages: [],
          profiles: {},
          lastProfileSent: 0,
        });
      return [id, old];
    }),
  );
  if (activeRoom && !state.rooms[activeRoom]) activeRoom = "";
  redraw();
}
async function readVault(stored) {
  if (!stored || stored.salt !== persistedSalt) {
    location.reload();
    throw Error("The account was reset or replaced in another window.");
  }
  const value = await C.decrypt(vaultKey, stored.box, { vault: 1 });
  for (const room of Object.values(value.state.rooms)) {
    if (!room.credential && value.who)
      room.credential = {
        identity: value.who,
        account: await C.fingerprint(value.who.pub),
      };
  }
  return durableState(value.state);
}
function synchronizeVault() {
  return queueVault(async () => {
    if (!vaultKey) return;
    const stored = await storage.get();
    if (stored?.box?.nonce === vaultNonce && stored?.salt === persistedSalt)
      return;
    const remote = await readVault(stored);
    const visible = mergeVault(vaultBase, durableState(), remote);
    vaultBase = structuredClone(remote);
    vaultNonce = stored.box.nonce;
    applyVault(visible);
  });
}
function save({ replace = false } = {}) {
  return queueVault(async () => {
    const local = structuredClone(durableState()),
      base = structuredClone(vaultBase);
    for (let attempt = 0; attempt < 8; attempt++) {
      const stored = await storage.get();
      if ((stored?.salt ?? null) !== persistedSalt)
        throw Error(
          "The account changed in another window. Reload to continue.",
        );
      const remote = replace
        ? { rooms: {} }
        : stored?.box.nonce === vaultNonce
          ? vaultBase
          : stored
            ? await readVault(stored)
            : { rooms: {} };
      const merged = replace ? local : mergeVault(base, local, remote);
      const nonce = stored?.box.nonce ?? null;
      if (replace || !stored || C.canonical(merged) !== C.canonical(remote)) {
        const next = {
          salt: C.b64(salt),
          box: await C.encrypt(
            vaultKey,
            {
              ...(legacyIdentity ? { who: legacyIdentity } : {}),
              state: merged,
            },
            { vault: 1 },
          ),
        };
        try {
          await storage.put(next, persistedSalt, nonce);
        } catch (error) {
          if (error.code === "VAULT_CONFLICT") continue;
          throw error;
        }
        persistedSalt = next.salt;
        vaultNonce = next.box.nonce;
        const channel = new BroadcastChannel("farchat-device");
        channel.postMessage({ type: "vault-updated", from: deviceSession });
        channel.close();
      } else vaultNonce = nonce;
      vaultBase = structuredClone(merged);
      applyVault(mergeVault(local, durableState(), merged));
      return;
    }
    throw Error("The account is busy in another window. Please try again.");
  });
}
async function api(path, body, credential) {
  const room = path.match(/^\/api\/rooms\/([\w-]+)/)?.[1];
  credential ??= state.rooms[room]?.credential;
  const { identity: who, account } = credential || {};
  const method = body === undefined ? "GET" : "POST";
  const headers = { "Content-Type": "application/json" };
  if (who) {
    const time = Date.now(),
      nonce = C.id();
    headers["X-Farchat-Auth"] = btoa(
      JSON.stringify({
        account,
        time,
        nonce,
        signature: await C.sign(
          who,
          C.requestData(method, path, body ?? null, account, time, nonce),
        ),
      }),
    );
  }
  return requestJSON(path, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    cache: "no-store",
  });
}
async function newCredential() {
  const identity = await C.identity(),
    account = await C.fingerprint(identity.pub);
  const credential = { identity, account };
  await api(
    "/api/register",
    {
      pub: identity.pub,
      signature: await C.sign(identity, { v: 1, register: identity.pub }),
    },
    credential,
  );
  return credential;
}
async function envelope(room, epoch, to, pub, key) {
  const { identity: who, account } = state.rooms[room].credential;
  const context = { v: 1, room, epoch, from: account, to };
  const box = await C.wrap(pub, key, context);
  return { context, box, signature: await C.sign(who, { context, box }) };
}
async function send(
  type,
  value,
  signal = false,
  room = activeRoom,
  refresh = true,
) {
  const r = state.rooms[room];
  const { identity: who, account } = r?.credential || {};
  if (!r?.key) throw Error("Waiting for a key");
  const context = {
    v: 1,
    room,
    epoch: r.epoch,
    from: account,
    id: C.id(),
    type,
  };
  const box = await C.encrypt(
    C.unb64(r.key),
    { ...value, sentAt: Date.now() },
    context,
  );
  await api("/api/rooms/" + room, {
    action: type === "room-title" ? "title" : signal ? "signal" : "send",
    message: { context, box, signature: await C.sign(who, { context, box }) },
  });
  if (refresh) await poll();
}
function profileFor(room, account) {
  const saved =
    account === room.credential.account
      ? room.ownProfile
      : room.profiles?.[account];
  return {
    nickname: saved?.nickname || memberName(account),
    description: saved?.description || "",
  };
}
async function publishProfile(room) {
  const local = state.rooms[room];
  if (!local?.key || !local.ownProfile) return;
  // send() normally polls after posting. Suppress that extra poll here because
  // this function can itself run during a poll and should only post one signal.
  const previous = local.lastProfileSent || 0;
  const epoch = local.epoch;
  local.lastProfileSent = Date.now();
  try {
    await send(
      "profile",
      { ...local.ownProfile, text: local.ownProfile.description },
      true,
      room,
      false,
    );
  } catch (error) {
    local.lastProfileSent = previous;
    // A failed profile POST must not bypass the signed revocation returned by
    // the next GET. Rotation can also invalidate an in-flight profile signal.
    if (
      error.status === 403 ||
      state.rooms[room] !== local ||
      local.epoch !== epoch
    ) {
      local.lastProfileSent = 0;
      return;
    }
    throw error;
  }
}
async function renewAfterDeparture(room, epoch, members) {
  const { identity, account } = state.rooms[room].credential,
    key = C.random();
  const data = {
    v: 1,
    type: "rotation",
    room,
    epoch: epoch + 1,
    from: account,
    exclude: [],
  };
  const envelopes = await Promise.all(
    Object.entries(members).map(([to, pub]) =>
      envelope(room, epoch + 1, to, pub, key),
    ),
  );
  await api("/api/rooms/" + room, {
    action: "rotate",
    epoch,
    exclude: [],
    rotation: { data, signature: await C.sign(identity, data) },
    envelopes,
  });
}
async function poll() {
  if (busy || !vaultKey || !activeRoom) return;
  busy = true;
  const room = activeRoom;
  try {
    const local = state.rooms[room];
    if (local.claiming) return;
    const { identity: who, account } = local.credential;
    const data = await api(
      "/api/rooms/" + room + "?after=" + (local.cursor || 0),
    );
    if (data.left) {
      await verifyDeparture(data.departure, {
        room,
        account,
        members: local.members,
      });
      delete state.rooms[room];
      if (activeRoom === room) activeRoom = "";
      await save();
      redraw("You left this chat. Local keys and conversation were removed.");
      return;
    }
    if (data.admissionPending) {
      local.key = null;
      local.messages = [];
      local.profiles = {};
      await save();
      redraw();
      return;
    }
    if (data.revoked) {
      const notice = await verifyRotation(data.rotation, {
        room,
        account,
        revoked: true,
        members: local.members,
      });
      delete state.rooms[room];
      if (activeRoom === room) activeRoom = "";
      await save();
      redraw(
        `Access revoked: key rotation, epoch ${notice.epoch}. Local conversation deleted.`,
      );
      return;
    }
    if (data.destroyed) {
      delete state.rooms[room];
      activeRoom = "";
      await save();
      redraw();
      return;
    }
    const oldMembers = local.members || {};
    const members = Object.fromEntries(data.members.map((m) => [m.id, m.pub]));
    for (const [a, pub] of Object.entries(members)) {
      if (
        (await C.fingerprint(pub)) !== a ||
        (oldMembers[a] && C.canonical(oldMembers[a]) !== C.canonical(pub))
      )
        throw Error("Member key substitution detected");
    }
    if (data.epoch < local.epoch) throw Error("Epoch rollback detected");
    if (data.rotationRequired) {
      await verifyDeparture(data.departure, {
        room,
        epoch: data.epoch,
        members: local.members,
      });
      local.key = null;
      local.messages = [];
      local.profiles = {};
      local.members = members;
      local.epoch = data.epoch;
      local.lastProfileSent = 0;
      await save();
      try {
        await renewAfterDeparture(room, data.epoch, members);
      } catch (error) {
        // Membership may have been revoked while renewal was in flight. Let
        // the next GET deliver its signed departure/revocation receipt.
        if (error.status !== 409 && error.status !== 403) throw error;
      }
      redraw();
      return;
    }
    if (data.epoch > 1)
      await verifyRotation(data.rotation, {
        room,
        epoch: data.epoch,
        members: local.members,
      });

    if (data.epoch > local.epoch) {
      local.key = null;
      local.messages = [];
      local.profiles = {};
      local.epoch = data.epoch;
      local.lastProfileSent = 0;
    }
    local.members = members;
    local.pending = data.pending;
    for (const event of [...(data.key ? [data.key] : []), ...data.events]) {
      const p = event.payload;
      if (event.epoch === local.epoch && event.kind === "key") {
        if (
          p.context.room !== room ||
          p.context.epoch !== local.epoch ||
          p.context.to !== account ||
          p.context.from !== event.from ||
          !members[event.from] ||
          !(await C.verify(
            members[event.from],
            { context: p.context, box: p.box },
            p.signature,
          ))
        )
          throw Error("Invalid key envelope signature");
        local.key = C.b64(await C.unwrap(who, p.box, p.context));
      }
      local.cursor = Math.max(
        local.cursor || 0,
        data.events.some((e) => e.id === event.id) ? event.id : 0,
      );
    }
    // Process current key before the history page, including on first join.
    if (local.key) {
      if (data.title) {
        const event = data.title,
          p = event.payload;
        if (
          p.context?.room !== room ||
          p.context.epoch !== local.epoch ||
          p.context.from !== event.from ||
          p.context.type !== "room-title" ||
          !members[event.from] ||
          !(await C.verify(
            members[event.from],
            { context: p.context, box: p.box },
            p.signature,
          ))
        )
          throw Error("Invalid shared chat title");
        const value = await C.decrypt(C.unb64(local.key), p.box, p.context);
        if (
          typeof value.title !== "string" ||
          !value.title.trim() ||
          value.title.length > 80
        )
          throw Error("Invalid shared chat title");
        if (
          !local.sharedTitle ||
          local.sharedTitle.epoch < local.epoch ||
          (local.sharedTitle.epoch === local.epoch &&
            event.id >= local.sharedTitle.sequence)
        )
          local.sharedTitle = {
            title: value.title,
            epoch: local.epoch,
            sequence: event.id,
          };
      } else if (
        local.sharedTitle?.title ||
        (local.title && local.title !== roomTitle(room, {}))
      ) {
        await send(
          "room-title",
          { title: roomTitle(room, local) },
          false,
          room,
          false,
        );
      }
      for (const event of data.events) {
        if (event.epoch !== local.epoch || event.kind !== "message") continue;
        const p = event.payload;
        if (
          !members[event.from] ||
          p.context.from !== event.from ||
          p.context.room !== room ||
          p.context.epoch !== local.epoch ||
          !(await C.verify(
            members[event.from],
            { context: p.context, box: p.box },
            p.signature,
          ))
        )
          throw Error("Invalid message signature");
        if (
          !local.messages.some(
            (m) => m.id === p.context.id && m.from === event.from,
          )
        )
          local.messages.push({
            ...(await C.decrypt(C.unb64(local.key), p.box, p.context)),
            id: p.context.id,
            from: event.from,
            type: p.context.type,
          });
      }
      local.profiles = {};
      for (const event of data.signals || []) {
        const p = event.payload;
        if (
          p.context.room === room &&
          p.context.epoch === local.epoch &&
          p.context.from === event.from &&
          members[event.from] &&
          (await C.verify(
            members[event.from],
            { context: p.context, box: p.box },
            p.signature,
          ))
        ) {
          const value = await C.decrypt(C.unb64(local.key), p.box, p.context);
          if (p.context.type === "profile") {
            const nickname =
              typeof value.nickname === "string"
                ? value.nickname.trim().slice(0, 60)
                : "";
            const description =
              typeof value.description === "string"
                ? value.description
                : typeof value.text === "string"
                  ? value.text
                  : "";
            local.profiles[event.from] = {
              nickname: nickname || memberName(event.from),
              description: description.slice(0, 500),
            };
          }
        }
      }
    }
    if (
      local.key &&
      local.ownProfile &&
      Date.now() - (local.lastProfileSent || 0) > 20000
    )
      await publishProfile(room);
    // Persist our own encrypted profile, never received profiles or messages.
    await save();
    redraw();
  } catch (e) {
    if (e.status === 403) {
      delete state.rooms[room];
      if (activeRoom === room) activeRoom = "";
      await save();
    }
    redraw(e.message);
  } finally {
    busy = false;
  }
}
function Dialog({ title, drawer = false, onClose, children, error }) {
  const ref = useRef();
  useEffect(() => {
    const dialog = ref.current;
    dialog.showModal();
    return () => dialog.close();
  }, []);
  return html`<dialog
    ref=${ref}
    class=${drawer ? "dialog details-drawer" : "dialog"}
    aria-label=${title}
    onClose=${onClose}
    onClick=${(e) => {
      if (e.target === e.currentTarget) {
        const box = e.currentTarget.getBoundingClientRect();
        if (
          e.clientX < box.left ||
          e.clientX > box.right ||
          e.clientY < box.top ||
          e.clientY > box.bottom
        )
          onClose();
      }
    }}
  >
    <div class="dialog-header">
      <h2>${title}</h2>
      <button class="icon-button" aria-label="Close dialog" onClick=${onClose}>
        <${Icon} name="close" />
      </button>
    </div>
    ${error && html`<p role="alert" class="error">${error}</p>`}${children}
  </dialog>`;
}
function App() {
  const [unlocked, setUnlocked] = useState(false),
    [password, setPassword] = useState(""),
    [backupStep, setBackupStep] = useState(false),
    [backupDownloaded, setBackupDownloaded] = useState(false),
    [importedAccount, setImportedAccount] = useState(null),
    [replaceAccount, setReplaceAccount] = useState(false),
    [hasVault, setHasVault] = useState(null),
    [deviceAvailable, setDeviceAvailable] = useState(false),
    [deviceRecord, setDeviceRecord] = useState(null),
    [pendingInvite, setPendingInvite] = useState(incoming),
    [error, setError] = useState(""),
    [drafts, setDrafts] = useState({}),
    [voice, setVoice] = useState(null),
    [voiceVersion, setVoiceVersion] = useState(0),
    [stickersOpen, setStickersOpen] = useState(false),
    [replyDrafts, setReplyDrafts] = useState({}),
    [link, setLink] = useState(""),
    [working, setWorking] = useState(false),
    [search, setSearch] = useState(""),
    [mobileThread, setMobileThread] = useState(false),
    [menuOpen, setMenuOpen] = useState(false),
    [modal, setModal] = useState(null),
    [name, setName] = useState(""),
    [nickname, setNickname] = useState(""),
    [inviteNickname, setInviteNickname] = useState(""),
    [description, setDescription] = useState(""),
    [retained, setRetained] = useState({}),
    [rotationSnapshot, setRotationSnapshot] = useState(null),
    [joinLink, setJoinLink] = useState(incoming || ""),
    [copied, setCopied] = useState(false),
    [showJump, setShowJump] = useState(false),
    [, tick] = useState(0);
  const accountInput = useRef();
  const pendingRuns = useRef(0);
  const messageList = useRef(),
    composerInput = useRef(),
    followBottom = useRef(true),
    previousRoom = useRef("");
  const currentVoice =
    voice?.room === activeRoom && voice.epoch === state.rooms[activeRoom]?.epoch
      ? voice
      : null;
  const replyDraft =
    replyDrafts[activeRoom]?.epoch === state.rooms[activeRoom]?.epoch &&
    state.rooms[activeRoom]?.key
      ? replyDrafts[activeRoom]
      : null;
  const text = drafts[activeRoom] || "";
  const setText = (value) =>
    setDrafts((previous) => ({ ...previous, [activeRoom]: value }));
  useEffect(() => {
    const viewport = window.visualViewport;
    const resize = () =>
      document.documentElement.style.setProperty(
        "--app-height",
        `${viewport?.height || window.innerHeight}px`,
      );
    resize();
    window.addEventListener("resize", resize);
    viewport?.addEventListener("resize", resize);
    const pop = (e) => setMobileThread(Boolean(e.state?.chat));
    window.addEventListener("popstate", pop);
    return () => {
      window.removeEventListener("resize", resize);
      viewport?.removeEventListener("resize", resize);
      window.removeEventListener("popstate", pop);
    };
  }, []);
  async function refreshDeviceUnlock() {
    const [stored, device] = await Promise.all([
      storage.get(),
      storage.getDeviceUnlock(),
    ]);
    setDeviceRecord(device?.salt === stored?.salt ? device || null : null);
  }
  useEffect(() => {
    deviceUnlockAvailable().then(setDeviceAvailable);
    refreshDeviceUnlock().catch(() => {});
  }, []);
  useEffect(() => {
    const channel = new BroadcastChannel("farchat-device");
    channel.onmessage = (event) => {
      if (event.data?.from === deviceSession) return;
      if (event.data?.type === "reset") location.reload();
      if (event.data?.type === "device-unlock-updated")
        refreshDeviceUnlock().catch(() => {});
      if (event.data?.type === "vault-updated") {
        if (vaultKey)
          synchronizeVault().catch((error) => redraw(error.message));
        else storage.get().then((value) => setHasVault(Boolean(value)));
      }
    };
    const refresh = () => {
      if (vaultKey && document.visibilityState === "visible")
        synchronizeVault().catch((error) => redraw(error.message));
    };
    window.addEventListener("focus", refresh);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      channel.close();
      window.removeEventListener("focus", refresh);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, []);
  useEffect(() => {
    storage
      .get()
      .then((value) => setHasVault(Boolean(value)))
      .catch(() =>
        setError(
          "Local storage is unavailable. Allow this site to store your encrypted vault.",
        ),
      );
  }, []);
  useEffect(() => {
    const onHash = () => {
      const value = readInvitation();
      if (value) {
        incoming = value;
        setPendingInvite(value);
        setJoinLink(value);
        if (unlocked) run(() => join(value))();
      }
    };
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, [unlocked]);
  redraw = (e) => {
    if (e) setError(e);
    tick((n) => n + 1);
  };
  const run =
    (fn, preserveError = false) =>
    async () => {
      pendingRuns.current++;
      setWorking(true);
      if (!preserveError) setError("");
      try {
        await fn();
        redraw();
      } catch (e) {
        setError(e.message);
      } finally {
        pendingRuns.current--;
        setWorking(pendingRuns.current > 0);
      }
    };
  useEffect(() => {
    if (!unlocked) return;
    const timer = setInterval(poll, 2500);
    return () => clearInterval(timer);
  }, [unlocked]);
  const r = state.rooms[activeRoom];
  const { identity: who, account } = r?.credential || {};
  useLayoutEffect(() => {
    setStickersOpen(false);
    setVoice(null);
    setReplyDrafts((previous) =>
      Object.fromEntries(
        Object.entries(previous).filter(
          ([room, reply]) =>
            reply &&
            state.rooms[room]?.key &&
            state.rooms[room].epoch === reply.epoch,
        ),
      ),
    );
  }, [activeRoom, r?.epoch, r?.key, backupStep]);
  useLayoutEffect(() => {
    const input = composerInput.current;
    if (input) {
      input.style.height = "auto";
      input.style.height = Math.min(input.scrollHeight, 130) + "px";
    }
    const list = messageList.current;
    if (list && (followBottom.current || previousRoom.current !== activeRoom)) {
      list.scrollTop = list.scrollHeight;
      followBottom.current = true;
      setShowJump(false);
    }
    previousRoom.current = activeRoom;
  }, [
    activeRoom,
    r?.messages.length,
    mobileThread,
    unlocked,
    backupStep,
    text,
  ]);
  useEffect(() => {
    if (!r) {
      setMenuOpen(false);
      setModal(null);
      setDrafts((previous) =>
        Object.fromEntries(
          Object.entries(previous).filter(([id]) => state.rooms[id]),
        ),
      );
      setMobileThread(false);
    }
  }, [Boolean(r)]);
  function openModal(type) {
    setError("");
    setMenuOpen(false);
    setCopied(false);
    setName(type === "rename" ? roomTitle(activeRoom, r) : "");
    if (type === "profile") {
      const profile = profileFor(r, account);
      setNickname(profile.nickname);
      setDescription(profile.description);
    }
    if (type === "rotate") {
      const accounts = Object.keys(r.members).sort();
      setRotationSnapshot({ room: activeRoom, epoch: r.epoch, accounts });
      setRetained(Object.fromEntries(accounts.map((a) => [a, true])));
    }
    setModal(type);
  }
  function showThread() {
    setMobileThread(true);
    if (matchMedia("(max-width: 760px)").matches && !history.state?.chat)
      history.pushState(
        { ...history.state, chat: true },
        "",
        location.pathname,
      );
  }
  async function openRoom(id) {
    activeRoom = id;
    setLink("");
    setMenuOpen(false);
    followBottom.current = true;
    showThread();
    redraw();
    await poll();
  }
  function backToChats() {
    setMenuOpen(false);
    if (history.state?.chat) history.back();
    else setMobileThread(false);
  }
  async function unlock(deviceKey) {
    if (!deviceKey && password.length < 12)
      throw Error("Use a password with at least 12 characters");
    const existing = await storage.get();
    vaultNonce = existing?.box.nonce ?? null;
    if (importedAccount && existing && !replaceAccount)
      throw Error(
        "Confirm replacing the account on this device before importing.",
      );
    if (deviceKey && (!existing || importedAccount))
      throw Error("Use your password to import or create an account.");
    const stored = importedAccount?.vault || existing;
    persistedSalt = existing?.salt ?? null;
    salt = stored ? C.unb64(stored.salt) : C.random(16);
    let candidateKey;
    if (importedAccount) {
      const restored = await openAccountFile(stored, password);
      salt = C.random(16);
      candidateKey = await C.passwordKey(password, salt);
      state = restored.state;
      legacyIdentity = undefined;
    } else candidateKey = deviceKey || (await C.passwordKey(password, salt));
    if (stored && !importedAccount) {
      let v;
      try {
        v = await C.decrypt(candidateKey, stored.box, { vault: 1 });
      } catch {
        throw Error(
          "Unable to unlock this vault. Check your password and try again.",
        );
      }
      legacyIdentity = v.who;
      state = v.state;
      for (const room of Object.values(state.rooms)) {
        if (!room.credential)
          room.credential = {
            identity: legacyIdentity,
            account: await C.fingerprint(legacyIdentity.pub),
          };
        room.cursor = 0;
        room.messages = [];
        room.profiles = {};
      }
    }
    vaultKey = candidateKey;
    vaultBase = structuredClone(durableState());
    await save({ replace: Boolean(importedAccount) });
    if (importedAccount) {
      const channel = new BroadcastChannel("farchat-device");
      channel.postMessage({ type: "reset", from: deviceSession });
      channel.close();
    }
    await refreshDeviceUnlock();
    setImportedAccount(null);
    setReplaceAccount(false);
    setPassword("");
    setHasVault(true);
    setBackupDownloaded(false);
    setBackupStep(!stored);
    setUnlocked(true);
    activeRoom = Object.keys(state.rooms)[0] || "";
    if (importedAccount) {
      // A snapshot may have been saved while a successful one-time claim lost
      // its reply. The restored credential can recover without the original URL.
      for (const [id, local] of Object.entries(state.rooms)) {
        if (!local.claiming) continue;
        try {
          await api("/api/rooms/" + id);
          local.claiming = false;
          await save();
        } catch (error) {
          if (error.status !== 403 && error.status !== 404) throw error;
        }
      }
    }
    const invitation = readInvitation() || incoming || pendingInvite;
    if (invitation) {
      await join(invitation);
      return;
    }
    await poll();
  }
  async function unlockWithDevice() {
    const stored = await storage.get(),
      record = await storage.getDeviceUnlock();
    const key = await openDeviceUnlock(record, stored?.salt);
    await unlock(key);
  }
  async function configureDeviceUnlock() {
    const stored = await storage.get();
    if (!vaultKey || stored?.salt !== persistedSalt)
      throw Error("Unlock this account with your password first.");
    const record = await enableDeviceUnlock(vaultKey, stored.salt);
    await storage.setDeviceUnlock(record, stored.salt);
    setDeviceRecord(record);
    notifyDeviceUnlock();
  }
  function notifyDeviceUnlock() {
    const channel = new BroadcastChannel("farchat-device");
    channel.postMessage({ type: "device-unlock-updated", from: deviceSession });
    channel.close();
  }
  async function disableDeviceUnlock() {
    await storage.setDeviceUnlock(null, persistedSalt);
    setDeviceRecord(null);
    notifyDeviceUnlock();
  }
  async function chooseAccountFile(event) {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    if (file.size > MAX_ACCOUNT_FILE_BYTES)
      throw Error("Maximum account file size: 16 MiB.");
    const vault = parseAccountFile(await file.text());
    setImportedAccount({ vault, name: file.name });
    setReplaceAccount(false);
    setPassword("");
    setError("");
  }
  async function downloadAccount() {
    await save();
    const vault = await storage.get();
    if (!vault || vault.salt !== C.b64(salt))
      throw Error("The local account changed. Reload to continue.");
    const url = URL.createObjectURL(
      new Blob([accountFile(vault)], { type: "application/json" }),
    );
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download =
      "farchat-account-" + new Date().toISOString().slice(0, 10) + ".json";
    anchor.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    setBackupDownloaded(true);
  }
  async function resetDevice() {
    await storage.reset();
    const channel = new BroadcastChannel("farchat-device");
    channel.postMessage({ type: "reset", from: deviceSession });
    channel.close();
    location.reload();
  }
  async function create(title) {
    const credential = await newCredential();
    const result = await api("/api/rooms", {}, credential);
    state.rooms[result.room] = {
      title: title.trim().slice(0, 80) || roomTitle(result.room, {}),
      credential,
      epoch: 1,
      key: C.b64(C.random()),
      messages: [],
      members: { [credential.account]: credential.identity.pub },
      cursor: 0,
    };
    activeRoom = result.room;
    setModal(null);
    showThread();
    followBottom.current = true;
    await save();
    await poll();
  }
  function clearInvitation(expected) {
    if (typeof expected === "string" && incoming && incoming !== expected)
      return;
    incoming = null;
    setPendingInvite(null);
    setJoinLink("");
    forgetInvitation();
  }
  async function join(raw) {
    if (!raw) return;
    if (typeof raw !== "string" || raw.length > 65536)
      throw Error("Invalid invitation link.");
    incoming = raw;
    rememberInvitation(raw);
    setPendingInvite(raw);
    if (joining) {
      await joining;
      if (incoming && incoming !== raw) return;
      return join(raw);
    }
    let finish;
    joining = new Promise((resolve) => {
      finish = resolve;
    });
    let room,
      provisional = false;
    try {
      const token = shortInvitationToken(raw);
      const cached =
        token &&
        Object.entries(state.rooms).find(([, local]) =>
          local.inviteTokens?.includes(token),
        );
      const recover = async (id) => {
        const local = state.rooms[id];
        if (!local) return false;
        if (local.claiming) {
          try {
            await api("/api/rooms/" + id);
          } catch (error) {
            if (error.status === 403 || error.status === 404) return false;
            throw error;
          }
          local.claiming = false;
          await save();
        }
        clearInvitation(raw);
        setModal(null);
        setError("");
        await openRoom(id);
        return true;
      };
      if (cached) {
        room = cached[0];
        if (await recover(room)) return;
      }
      const ticket = await parseInvitation(
        raw,
        async (token) =>
          (await api("/api/invitations/resolve", { token })).ticket,
      );
      room = ticket.data.room;
      let local = state.rooms[room];
      if (local && token && !cached) {
        local.inviteTokens = [
          ...new Set([...(local.inviteTokens || []), token]),
        ];
        await save();
      }
      if (!cached && (await recover(room))) return;
      if (ticket.data.expires <= Date.now()) {
        clearInvitation(raw);
        throw Object.assign(
          Error("This invitation has expired. Ask a member for a new link."),
          { code: "INVITE_EXPIRED" },
        );
      }
      const invitedNickname = await openInviteNickname(raw, ticket);
      if (!local) {
        local = {
          credential: await newCredential(),
          epoch: ticket.data.epoch,
          key: null,
          cursor: 0,
          messages: [],
          members: { [ticket.data.issuer]: ticket.pub },
          claiming: true,
          ownProfile: invitedNickname
            ? { nickname: invitedNickname, description: "" }
            : null,
        };
        state.rooms[room] = local;
      }
      const digest = await invitationToken(ticket);
      local.inviteTokens = [
        ...new Set([...(local.inviteTokens || []), digest]),
      ];
      provisional = true;
      // Save the private credential before claiming. If the reply is lost,
      // reloading can recover the pending request without spending another link.
      await save();
      await api("/api/join", { ticket }, local.credential);
      local.claiming = false;
      await save();
      clearInvitation(raw);
      setModal(null);
      setError("");
      await openRoom(room);
    } catch (error) {
      if (
        (provisional || state.rooms[room]?.claiming) &&
        (error.code === "INVITE_EXPIRED" ||
          error.status === 400 ||
          error.status === 403 ||
          error.status === 404 ||
          error.status === 409 ||
          error.status === 410)
      ) {
        delete state.rooms[room];
        if (activeRoom === room) activeRoom = "";
        await save();
        clearInvitation(raw);
      }
      throw error;
    } finally {
      joining = null;
      finish();
    }
  }
  async function invite(requestedName = "") {
    if (!r.key) throw Error("No key available");
    const data = {
      v: 1,
      id: C.id(),
      room: activeRoom,
      epoch: r.epoch,
      issuer: account,
      expires: Date.now() + INVITATION_LIFETIME_MS,
    };
    let secret = "";
    if (requestedName.trim()) {
      const sealed = await sealInviteNickname(data, requestedName);
      data.nickname = sealed.box;
      secret = "." + sealed.secret;
    }
    const ticket = { data, pub: who.pub, signature: await C.sign(who, data) };
    const token = await invitationToken(ticket);
    const result = await api("/api/rooms/" + activeRoom, {
      action: "invite",
      ticket,
    });
    if (result.token !== token)
      throw Error(
        "The server could not create a verified short invitation. Update the server and try again.",
      );
    r.inviteTokens = [...new Set([...(r.inviteTokens || []), token])];
    await save();
    setLink(location.origin + "/#i=" + token + secret);
    setInviteNickname(requestedName);
    setMenuOpen(false);
    setCopied(false);
    setModal("invite");
  }
  async function approve(p) {
    if (
      !r.key ||
      !(await C.verify(who.pub, p.ticket.data, p.ticket.signature)) ||
      (await C.fingerprint(p.pub)) !== p.account
    )
      throw Error("Invalid invitation");
    if (
      !confirm(
        "Verify this room fingerprint through an independent channel:\n" +
          p.account +
          "\nShare the key?",
      )
    )
      return;
    await api("/api/rooms/" + activeRoom, {
      action: "approve",
      pending: p.id,
      envelope: await envelope(
        activeRoom,
        r.epoch,
        p.account,
        p.pub,
        C.unb64(r.key),
      ),
    });
    await poll();
  }
  async function rotate() {
    const room = activeRoom;
    if (
      !rotationSnapshot ||
      rotationSnapshot.room !== room ||
      rotationSnapshot.epoch !== r.epoch ||
      JSON.stringify(rotationSnapshot.accounts) !==
        JSON.stringify(Object.keys(r.members).sort())
    )
      throw Error(
        "Room membership or keys changed. Reopen this window and review the members again.",
      );
    const exclude = rotationSnapshot.accounts.filter(
      (a) => a !== account && !retained[a],
    );
    const key = C.random(),
      epoch = r.epoch + 1;
    const envelopes = await Promise.all(
      Object.entries(r.members)
        .filter(([a]) => !exclude.includes(a))
        .map(([a, p]) => envelope(room, epoch, a, p, key)),
    );
    await api("/api/rooms/" + room, {
      action: "rotate",
      rotation: await (async () => {
        const data = {
          v: 1,
          type: "rotation",
          room,
          epoch,
          from: account,
          exclude,
        };
        return { data, signature: await C.sign(who, data) };
      })(),
      epoch: r.epoch,
      exclude,
      envelopes,
    });
    r.epoch = epoch;
    r.key = C.b64(key);
    r.messages = [];
    r.profiles = {};
    r.lastProfileSent = 0;
    await save();
    await poll();
    setModal(null);
    setMenuOpen(true);
  }
  async function leaveChat() {
    const room = activeRoom,
      local = state.rooms[room],
      { identity, account } = local.credential;
    const data = {
      v: 1,
      type: "leave",
      room,
      epoch: local.epoch,
      from: account,
    };
    const reply = await api("/api/rooms/" + room, {
      action: "leave",
      departure: { data, signature: await C.sign(identity, data) },
    });
    if (reply.left)
      await verifyDeparture(reply.departure, {
        room,
        account,
        members: local.members,
      });
    else if (reply.revoked)
      await verifyRotation(reply.rotation, {
        room,
        account,
        revoked: true,
        members: local.members,
      });
    else if (!reply.destroyed)
      throw Error(
        "Unable to confirm departure. Refresh the chat and try again.",
      );
    delete state.rooms[room];
    setDrafts((previous) => {
      const next = { ...previous };
      delete next[room];
      return next;
    });
    if (activeRoom === room) activeRoom = "";
    setModal(null);
    setMenuOpen(false);
    setMobileThread(false);
    setSearch("");
    await save();
  }
  async function saveProfile() {
    const room = activeRoom;
    r.ownProfile = {
      nickname:
        nickname.trim().replace(/\s+/g, " ").slice(0, 60) ||
        memberName(account),
      description: description.trim().slice(0, 500),
    };
    r.lastProfileSent = 0;
    await save();
    if (r.key) await publishProfile(room);
    setModal(null);
    setMenuOpen(true);
  }
  function selectReply(message) {
    setReplyDrafts((previous) => ({
      ...previous,
      [activeRoom]: {
        id: message.id,
        from: message.from,
        quote: messageQuote(message),
        epoch: r.epoch,
      },
    }));
    composerInput.current?.focus();
  }
  function jumpToMessage(message) {
    const row = Array.from(
      messageList.current?.querySelectorAll(".message-row") || [],
    ).find(
      (element) => element.dataset.message === message.from + ":" + message.id,
    );
    row?.scrollIntoView({ behavior: "smooth", block: "center" });
  }
  async function sendWithReply(type, value, target = activeRoom) {
    const selected = replyDrafts[target];
    const reply =
      selected?.epoch === state.rooms[target]?.epoch ? selected : null;
    await send(
      type,
      {
        ...value,
        ...(reply
          ? { replyTo: { id: reply.id, from: reply.from, quote: reply.quote } }
          : {}),
      },
      false,
      target,
    );
    if (reply)
      setReplyDrafts((previous) =>
        previous[target] === selected
          ? { ...previous, [target]: null }
          : previous,
      );
  }
  async function file(e) {
    const room = activeRoom;
    const f = e.target.files[0];
    if (!f) return;
    if (f.size > 4 * 1024 * 1024) throw Error("Maximum file size: 4 MiB");
    await sendWithReply(
      "file",
      { name: f.name, data: C.b64(await f.arrayBuffer()) },
      room,
    );
    e.target.value = "";
  }
  function download(m) {
    const url = URL.createObjectURL(
      new Blob([C.unb64(m.data)], { type: "application/octet-stream" }),
    );
    const a = document.createElement("a");
    a.href = url;
    a.download = m.name;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
  if (unlocked && backupStep)
    return html`<div class="auth-shell account-backup">
      <div class="auth-brand"><${Icon} name="chat" /> FarChat</div>
      <section class="auth-card">
        <div class="auth-emblem"><${Icon} name="shield" /></div>
        <h1>Save your account.</h1>
        <p>
          Download your encrypted account file. It is protected by the password
          you just entered. You will need both the file and that password to
          restore your chats on another device.
        </p>
        <p>
          ${Object.keys(state.rooms).length ? "This copy includes your current chat identities, keys and saved profiles." : "No chats yet. Download a new copy after creating or joining chats to include their keys."}
          Download a fresh copy after joining chats or rotating keys. Messages
          and attachments stay on the server.
        </p>
        ${error && html`<p role="alert" class="error">${error}</p>`}
        <button
          class="primary auth-submit"
          disabled=${working}
          onClick=${run(downloadAccount, true)}
        >
          Download encrypted account
        </button>
        ${
          deviceAvailable &&
          html`<div class="device-unlock-panel">
            <strong>Quick unlock on this device</strong>
            <p>
              Use Face ID, a fingerprint or your device PIN through a passkey.
              Keep your password for recovery and account files.
            </p>
            <button
              class="auth-upload"
              disabled=${working || Boolean(deviceRecord)}
              onClick=${run(configureDeviceUnlock)}
            >
              ${deviceRecord ? "Device unlock enabled" : "Enable Face ID / device unlock"}
            </button>
          </div>`
        }
        <button
          class="auth-submit backup-continue"
          disabled=${working || !backupDownloaded}
          onClick=${() => setBackupStep(false)}
        >
          Continue to chats
        </button>
      </section>
    </div>`;
  if (!unlocked)
    return html`<div class="auth-shell">
      <div class="auth-brand"><${Icon} name="chat" /> FarChat</div>
      <section class="auth-card">
        <div class="auth-emblem"><${Icon} name="lock" /></div>
        <span class="eyebrow">A LITTLE SPACE OF YOUR OWN</span>
        <h1>Your conversations.<br />Just between you.</h1>
        <p>
          ${importedAccount ? "Enter the password that protects your account file. The file is decrypted only on this device." : pendingInvite ? "You have a chat invitation. Create or unlock your local vault to continue automatically. This password protects keys on this device; it is not a chat password." : "Unlock your private messenger. Your keys stay on this device, protected by your password."}
        </p>
        ${error && html`<p role="alert" class="error">${error}</p>`}
        ${deviceRecord && hasVault && !importedAccount && html`<button class="primary auth-device" disabled=${working} onClick=${run(unlockWithDevice)}><${Icon} name="shield" />Unlock with Face ID / device</button>`}
        <form
          onSubmit=${(e) => {
            e.preventDefault();
            run(unlock)();
          }}
        >
          <label for="vault-password"
            >${importedAccount ? "Account file password" : "Local vault password"}</label
          ><input
            id="vault-password"
            type="password"
            minlength="12"
            autocomplete="current-password"
            placeholder="At least 12 characters"
            value=${password}
            onInput=${(e) => setPassword(e.target.value)}
            required
          />
          ${importedAccount && html`<p class="account-file-name">Selected file: ${importedAccount.name}</p>`}
          ${importedAccount && hasVault && html`<label class="account-replace"><input type="checkbox" checked=${replaceAccount} onChange=${(e) => setReplaceAccount(e.target.checked)} required />Replace the account on this device. Local chat keys not present in this file will be lost.</label>`}
          <button class="primary auth-submit" disabled=${working}>
            ${working ? "Please wait…" : importedAccount ? "Unlock account file" : pendingInvite ? (hasVault ? "Unlock and join chat" : "Create vault and join chat") : hasVault ? "Unlock messenger" : "Create vault / unlock"}<${Icon}
              name="back"
            />
          </button>
        </form>
        <input
          ref=${accountInput}
          type="file"
          accept=".json,application/json"
          hidden
          aria-label="Account file"
          onChange=${(e) => run(() => chooseAccountFile(e))()}
        />
        <button
          class="auth-upload"
          disabled=${working}
          onClick=${() => accountInput.current.click()}
        >
          Upload account file
        </button>
        ${
          importedAccount &&
          html`<button
            class="auth-upload"
            disabled=${working}
            onClick=${() => {
              setImportedAccount(null);
              setReplaceAccount(false);
              setPassword("");
              setError("");
            }}
          >
            Cancel file import
          </button>`
        }
        ${
          hasVault &&
          html`<button
            class="auth-reset"
            disabled=${working}
            onClick=${() => {
              setError("");
              setModal("reset");
            }}
          >
            Forgot password? Reset this device
          </button>`
        }
        <small
          ><${Icon} name="shield" /> End-to-end encrypted. No server-side
          password recovery.</small
        >
      </section>
      <p class="auth-note">Your device and application code must be trusted.</p>
      ${
        modal === "reset" &&
        html`<${Dialog} title="Reset account on this device" error=${error} onClose=${() => {
          if (!working) setModal(null);
        }}>
        <p>This permanently deletes all local account identities, private keys, chat access and saved profiles for this site in this browser. Your old conversations cannot be recovered with a new password.</p>
        <p>This does not leave chats or delete encrypted history on the server. To rejoin, ask a participant for a new invitation. An invitation currently open in this tab will be kept.</p>
        <div class="modal-actions">
          <button disabled=${working} onClick=${() => setModal(null)}>Cancel</button>
          <button class="danger" disabled=${working} onClick=${run(resetDevice)}>${working ? "Resetting…" : "Delete local account"}</button>
        </div>
      </${Dialog}>`
      }
    </div>`;
  const title = r ? roomTitle(activeRoom, r) : "";
  const rotationStale =
    modal === "rotate" &&
    (!rotationSnapshot ||
      rotationSnapshot.room !== activeRoom ||
      rotationSnapshot.epoch !== r?.epoch ||
      JSON.stringify(rotationSnapshot.accounts) !==
        JSON.stringify(Object.keys(r?.members || {}).sort()));
  const filtered = Object.entries(state.rooms).filter(([id, room]) =>
    roomTitle(id, room).toLowerCase().includes(search.toLowerCase()),
  );
  return html`<div
    class=${"messenger " + (mobileThread && r ? "thread-open" : "")}
  >
    ${
      error &&
      html`<div role="alert" class="error global-error">
        ${error}<button
          class="icon-button"
          aria-label="Dismiss error"
          onClick=${() => setError("")}
        >
          <${Icon} name="close" />
        </button>
      </div>`
    }
    ${pendingInvite && !working && html`<div class="invitation-retry"><span>Your invitation is ready.</span><button onClick=${run(() => join(pendingInvite))}>Continue joining</button><button onClick=${clearInvitation} aria-label="Dismiss invitation">Dismiss</button></div>`}
    <aside class="chat-sidebar" aria-label="Chats">
      <div class="sidebar-header">
        <div>
          <a class="brand" href="/">FarChat<span class="brand-dot"></span></a>
          <p>Your private corner of the internet</p>
        </div>
        <button
          class="icon-button new-chat-button"
          aria-label="New chat"
          title="New chat"
          disabled=${working}
          onClick=${() => openModal("create")}
        >
          <${Icon} name="plus" />
        </button>
      </div>
      <div class="chat-search">
        <${Icon} name="search" /><input
          aria-label="Search chats"
          placeholder="Search conversations"
          value=${search}
          onInput=${(e) => setSearch(e.target.value)}
        />
      </div>
      <div class="list-caption">
        <span>MESSAGES</span><span>${Object.keys(state.rooms).length}</span>
      </div>
      <nav class="chat-list" aria-label="Conversations">
        ${
          filtered.length
            ? filtered.map(([id, room]) => {
                const last = room.messages.at(-1);
                return html`<button
                  key=${id}
                  data-room=${id}
                  class=${"chat-row " + (activeRoom === id ? "selected" : "")}
                  aria-label=${"Open " + roomTitle(id, room)}
                  aria-pressed=${activeRoom === id}
                  onClick=${() => {
                    setError("");
                    openRoom(id).catch((error) => setError(error.message));
                  }}
                >
                  <${Avatar} seed=${id} /><span class="chat-row-copy"
                    ><strong>${roomTitle(id, room)}</strong
                    ><span
                      >${last ? (last.type === "file" ? "Attachment · " + last.name : last.type === "voice" ? "Voice message" : last.type === "sticker" ? "Sticker · " + (findSticker(last.pack, last.sticker)?.label || "Unknown") : last.type === "text" ? last.text : "Encrypted signal") : room.key ? "A private conversation" : "Waiting for approval"}</span
                    ></span
                  >${room.pending?.length ? html`<span class="request-count">${room.pending.length}</span>` : html`<${Icon} name="lock" />`}
                </button>`;
              })
            : html`<div class="list-empty">
                <${Icon} name=${search ? "search" : "chat"} /><strong
                  >${search ? "No conversations found" : "Start a conversation"}</strong
                >
                <p>
                  ${search ? "Try another name." : "A new chat is the beginning of something."}
                </p>
              </div>`
        }
      </nav>
      <div class="sidebar-footer">
        <button
          class="sidebar-join"
          onClick=${() => openModal("join")}
          disabled=${working}
        >
          <${Icon} name="link" />Join by link</button
        ><button
          class="icon-button"
          aria-label="Download account"
          title="Download encrypted account"
          disabled=${working}
          onClick=${() => {
            setBackupDownloaded(false);
            setBackupStep(true);
          }}
        >
          <${Icon} name="download" /></button
        ><button
          class="icon-button"
          aria-label="Device unlock"
          title="Device unlock settings"
          disabled=${working}
          onClick=${() => {
            setError("");
            setModal("device");
          }}
        >
          <${Icon} name="shield" /></button
        ><button
          class="icon-button"
          aria-label="Lock"
          title="Lock messenger"
          onClick=${() => location.reload()}
        >
          <${Icon} name="lock" />
        </button>
      </div>
    </aside>
    <main class="conversation" aria-label=${r ? title : "Conversation"}>
      ${
        r
          ? html`<header class="conversation-header">
              <button
                class="icon-button back-button"
                aria-label="Back to chats"
                onClick=${backToChats}
              >
                <${Icon} name="back" /></button
              ><${Avatar} seed=${activeRoom} />
              <div class="conversation-heading">
                <h1>${title}</h1>
                <p>
                  ${Object.keys(r.members || {}).length + " " + (Object.keys(r.members || {}).length === 1 ? "member" : "members")}<span>·</span>${r.key ? "End-to-end encrypted" : "Waiting for approval"}
                </p>
              </div>
              <span class="header-security" title="End-to-end encrypted"
                ><${Icon} name="lock" /></span
              ><button
                class="icon-button menu-toggle"
                aria-label="Chat menu"
                aria-haspopup="dialog"
                aria-expanded=${menuOpen}
                onClick=${() => setMenuOpen(true)}
              >
                <${Icon}
                  name="menu"
                />${r.pending?.length ? html`<span class="menu-dot"></span>` : null}
              </button>
            </header>`
          : html`<header class="conversation-header empty-header">
              <span><${Icon} name="shield" /> End-to-end encrypted</span>
            </header>`
      }
      ${
        r
          ? html`${r.pending?.length ? html`<div class="request-banner"><${Icon} name="users" /><span>${r.pending.length} ${r.pending.length === 1 ? "person wants" : "people want"} to join</span><button onClick=${() => setMenuOpen(true)}>Review</button></div>` : null}
              <div class="history-wrap">
                <section
                  ref=${messageList}
                  class="messages"
                  aria-label="Messages"
                  aria-live="polite"
                  onScroll=${(e) => {
                    const el = e.currentTarget;
                    const follow =
                      el.scrollHeight - el.scrollTop - el.clientHeight < 90;
                    followBottom.current = follow;
                    setShowJump(!follow);
                  }}
                >
                  ${
                    r.messages.length
                      ? html`<div class="history-start">
                            <${Icon} name="lock" />Only people in this chat can
                            read these messages.
                          </div>
                          ${r.messages.map(
                            (m) =>
                              html`<div
                                key=${m.from + ":" + m.id}
                                data-message=${m.from + ":" + m.id}
                                class=${"message-row " + (m.from === account ? "outgoing" : "incoming")}
                              >
                                ${m.from !== account ? html`<${Avatar} seed=${m.from} small=${true} />` : null}
                                <article
                                  class=${"bubble" + (m.type === "sticker" ? " image-sticker" : m.type === "text" && stickerEmojiCount(m.text) ? " emoji-sticker" : "")}
                                >
                                  <${ReplyQuote}
                                    reply=${m.replyTo}
                                    messages=${r.messages}
                                    author=${typeof m.replyTo?.from === "string" ? (m.replyTo.from === account ? "You" : profileFor(r, m.replyTo.from).nickname) : "Message"}
                                    onJump=${jumpToMessage}
                                  />
                                  <span class="message-author"
                                    >${m.from === account ? "You" : profileFor(r, m.from).nickname}</span
                                  >${
                                    m.type === "sticker"
                                      ? html`<${StickerImage}
                                          pack=${m.pack}
                                          id=${m.sticker}
                                        />`
                                      : m.type === "voice"
                                        ? html`<${VoiceMessage}
                                            data=${m.data}
                                            mime=${m.mime}
                                          />`
                                        : m.type === "file"
                                          ? html`<button
                                              class="attachment-message"
                                              aria-label=${"Download " + m.name}
                                              onClick=${() => download(m)}
                                            >
                                              <span class="attachment-icon"
                                                ><${Icon}
                                                  name="download" /></span
                                              ><span
                                                ><strong>${m.name}</strong
                                                ><small
                                                  >Encrypted attachment ·
                                                  Download</small
                                                ></span
                                              >
                                            </button>`
                                          : html`<p>
                                              ${m.type === "text" ? m.text : "Signal: " + m.type}
                                            </p>`
                                  }<span class="message-meta"
                                    >${Number.isFinite(m.sentAt) ? html`<time datetime=${new Date(m.sentAt).toISOString()}>${new Date(m.sentAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}</time>` : null}${m.from === account ? html`<span title="Stored on the server"><${Icon} name="check" /></span>` : null}</span
                                  >
                                </article>
                                ${m.from !== account && html`<button type="button" class="message-reply icon-button" aria-label="Reply to message" title="Reply" disabled=${working || !r.key} onClick=${() => selectReply(m)}><${Icon} name="reply" /></button>`}
                              </div>`,
                          )} `
                      : html`<div class="thread-empty">
                          <span class="thread-empty-avatar"
                            ><${Avatar} seed=${activeRoom} /><span
                              ><${Icon} name="lock" /></span
                          ></span>
                          <h2>
                            ${r.key ? "Just between you" : "A little patience"}
                          </h2>
                          <p>
                            ${r.key ? "Say hello. Your messages and files are end-to-end encrypted." : "Your inviter needs to approve your request and share the key before you can chat."}
                          </p>
                        </div>`
                  }
                </section>
                ${
                  showJump &&
                  html`<button
                    class="jump-latest icon-button"
                    aria-label="Jump to latest messages"
                    onClick=${() => {
                      followBottom.current = true;
                      messageList.current.scrollTop =
                        messageList.current.scrollHeight;
                      setShowJump(false);
                    }}
                  >
                    <${Icon} name="down" />
                  </button>`
                }
              </div>
              <form
                class="composer"
                onSubmit=${(e) => {
                  e.preventDefault();
                  if (working || !r.key) return;
                  if (currentVoice) {
                    if (currentVoice.stage !== "ready") return;
                    const recording = currentVoice;
                    run(async () => {
                      const data = C.b64(await recording.blob.arrayBuffer());
                      if (
                        !state.rooms[recording.room]?.key ||
                        state.rooms[recording.room].epoch !== recording.epoch
                      )
                        throw Error(
                          "Chat keys changed. Please record your message again.",
                        );
                      followBottom.current = true;
                      await sendWithReply(
                        "voice",
                        {
                          data,
                          mime: recording.mime,
                          duration: recording.duration,
                        },
                        recording.room,
                      );
                      setVoice(null);
                      setVoiceVersion((value) => value + 1);
                    })();
                    return;
                  }
                  const target = activeRoom,
                    original = text;
                  run(async () => {
                    const value = original.trim();
                    if (value) {
                      followBottom.current = true;
                      await sendWithReply("text", { text: value }, target);
                      setDrafts((previous) => ({
                        ...previous,
                        [target]:
                          previous[target] === original ? "" : previous[target],
                      }));
                    }
                  })();
                }}
              >
                <div class="composer-content">
                  ${
                    replyDraft &&
                    html`<div class="reply-draft" aria-label="Reply preview">
                      <div>
                        <strong
                          >Replying to
                          ${replyDraft.from === account ? "yourself" : profileFor(r, replyDraft.from).nickname}</strong
                        ><span>${replyDraft.quote}</span>
                      </div>
                      <button
                        type="button"
                        class="icon-button"
                        aria-label="Cancel reply"
                        title="Cancel reply"
                        disabled=${working}
                        onClick=${() => setReplyDrafts((previous) => ({ ...previous, [activeRoom]: null }))}
                      >
                        <${Icon} name="close" />
                      </button>
                    </div>`
                  }
                  ${
                    stickersOpen &&
                    html`<section
                      id="sticker-panel"
                      class="sticker-picker"
                      aria-label="Stickers"
                      onKeyDown=${(e) => {
                        if (e.key === "Escape") {
                          e.preventDefault();
                          setStickersOpen(false);
                        }
                      }}
                    >
                      <div class="sticker-picker-header">
                        <strong>FarChat protogens</strong
                        ><button
                          type="button"
                          class="icon-button"
                          aria-label="Close stickers"
                          onClick=${() => setStickersOpen(false)}
                        >
                          <${Icon} name="close" />
                        </button>
                      </div>
                      <div class="sticker-grid">
                        ${STICKERS.map(
                          (sticker) =>
                            html`<button
                              type="button"
                              key=${sticker.id}
                              aria-label=${"Send " + sticker.label.toLowerCase() + " sticker"}
                              title=${sticker.label}
                              disabled=${working || !r.key || Boolean(currentVoice)}
                              onClick=${() => {
                                const target = activeRoom,
                                  epoch = r.epoch;
                                run(async () => {
                                  if (
                                    state.rooms[target]?.epoch !== epoch ||
                                    !state.rooms[target]?.key
                                  )
                                    throw Error(
                                      "Chat keys changed. Open stickers again.",
                                    );
                                  followBottom.current = true;
                                  await sendWithReply(
                                    "sticker",
                                    { pack: STICKER_PACK, sticker: sticker.id },
                                    target,
                                  );
                                  setStickersOpen(false);
                                })();
                              }}
                            >
                              <${StickerImage}
                                pack=${STICKER_PACK}
                                id=${sticker.id}
                              />
                            </button>`,
                        )}
                      </div>
                    </section>`
                  }
                  <div class="composer-field">
                    <button
                      type="button"
                      class="icon-button sticker-toggle"
                      aria-label="Choose sticker"
                      title="Stickers"
                      aria-expanded=${stickersOpen}
                      aria-controls="sticker-panel"
                      disabled=${working || !r.key || Boolean(currentVoice)}
                      onClick=${() => setStickersOpen((value) => !value)}
                    >
                      <${Icon} name="sticker" />
                    </button>
                    ${
                      !currentVoice &&
                      html`<label
                          class=${"attach-button " + (!r.key ? "disabled" : "")}
                          title="Attach a file"
                          ><${Icon} name="attach" /><input
                            aria-label="Attach a file"
                            type="file"
                            disabled=${working || !r.key}
                            onChange=${(e) => run(() => file(e))()} /></label
                        ><textarea
                          ref=${composerInput}
                          rows="1"
                          aria-label="Message"
                          placeholder=${r.key ? "Write a message…" : "Waiting for approval…"}
                          maxlength="20000"
                          value=${text}
                          onInput=${(e) => setText(e.target.value)}
                          disabled=${!r.key}
                          onKeyDown=${(e) => {
                            if (
                              e.key === "Enter" &&
                              !e.shiftKey &&
                              !e.isComposing
                            ) {
                              e.preventDefault();
                              e.currentTarget.form.requestSubmit();
                            }
                          }}
                        />`
                    }
                    <${VoiceRecorder}
                      key=${activeRoom + ":" + r.epoch + ":" + Boolean(r.key) + ":" + voiceVersion}
                      room=${activeRoom}
                      epoch=${r.epoch}
                      disabled=${working || !r.key}
                      onChange=${(value) => {
                        setVoice(value);
                        if (value) setStickersOpen(false);
                      }}
                      onError=${setError}
                    />
                  </div>
                </div>
                <button
                  class="send-button"
                  aria-label="Send"
                  title="Send message"
                  disabled=${working || !r.key || (currentVoice ? currentVoice.stage !== "ready" : !text.trim())}
                >
                  <${Icon} name="send" />
                </button>
              </form> `
          : html`<div class="no-conversation">
              <span class="no-conversation-art"><${Icon} name="chat" /></span
              ><span class="eyebrow">YOUR CONVERSATIONS, YOUR SPACE</span>
              <h1>A little closer.<br />A lot more private.</h1>
              <p>
                Pick a conversation or start a new one.<br />The keys stay
                between you.
              </p>
              <button class="primary" onClick=${() => openModal("create")}>
                <${Icon} name="plus" />Start a new chat</button
              ><small><${Icon} name="lock" /> Private by design</small>
            </div>`
      }
    </main>
    ${
      r &&
      menuOpen &&
      html`<${Dialog} error=${error} title="Chat details" drawer=${true} onClose=${() => setMenuOpen(false)}><div class="details-identity"><${Avatar} seed=${activeRoom}/><h2>${title}</h2><p>${Object.keys(r.members || {}).length} members · End-to-end encrypted</p></div>${working ? html`<p class="details-status" role="status">Completing the current action…</p>` : !r.key ? html`<p class="details-status" role="status">Waiting for the chat encryption key…</p>` : null}<div class="details-actions" aria-busy=${working}><button disabled=${working || !r.key} onClick=${run(invite)}><${Icon} name="link"/><span>Invite<small>Share a single-use link</small></span></button><button onClick=${() => openModal("rename")}><${Icon} name="edit"/><span>Rename chat<small>Shared with everyone in this chat</small></span></button><button disabled=${working || !r.key} onClick=${() => openModal("rotate")}><${Icon} name="rotate"/><span>Rotate key<small>Revoke access and clear old history</small></span></button><button disabled=${working} onClick=${() => openModal("profile")}><${Icon} name="info"/><span>About me<small>Edit your nickname and description</small></span></button></div>
      ${(r.pending || []).map((p) => html`<section class="notice join-request"><strong>Join request · ${memberName(p.account)}</strong><code>${p.account}</code><button class="primary" disabled=${working} onClick=${run(() => approve(p))}>Verify fingerprint and share key</button></section>`)}
      <section class="details-section"><h3>Room security</h3><div class="security-status"><${Icon} name="shield"/><span>${r.key ? "Key received" : "Waiting for approval"}<small>Epoch ${r.epoch}</small></span></div><label>Your room fingerprint</label><code data-testid="own-fingerprint">${account}</code></section><section class="details-section"><h3>Members</h3>${Object.keys(
        r.members || {},
      ).map(
        (a) =>
          html`<div class="member">
            <${Avatar} seed=${a} small=${true} />
            <div>
              <strong
                >${profileFor(r, a).nickname + (a === account ? " · You" : "")}</strong
              >${profileFor(r, a).description ? html`<p>${profileFor(r, a).description}</p>` : null}<code
                >${a}</code
              >
            </div>
          </div>`,
      )}</section><button class="leave-chat" disabled=${working || r.claiming} onClick=${() => openModal("leave")}><${Icon} name="back"/>Leave chat</button><button class="details-lock" onClick=${() => location.reload()}><${Icon} name="lock"/>Lock messenger</button></${Dialog}>`
    }
    ${
      modal &&
      html`<${Dialog} error=${error} key=${modal} title=${{ create: "New chat", join: "Join a chat", rename: "Rename chat", invite: "Invite to chat", rotate: "Rotate key", profile: "About me", leave: "Leave chat", device: "Device unlock" }[modal]} onClose=${() => setModal(null)}>
      ${
        modal === "device"
          ? html`<div class="modal-form">
              <p>
                Quickly open your encrypted local account with Face ID, a
                fingerprint or the device PIN. The browser chooses the available
                verification method.
              </p>
              <p class="field-note">
                Your password still protects account downloads. This device
                setting is not included in backups and is removed when the
                account is reset or replaced.
              </p>
              ${
                deviceRecord
                  ? html`<p role="status">Device unlock is enabled.</p>
                      <button
                        class="danger"
                        disabled=${working}
                        onClick=${run(disableDeviceUnlock)}
                      >
                        Disable device unlock
                      </button>`
                  : deviceAvailable
                    ? html`<button
                        class="primary"
                        disabled=${working}
                        onClick=${run(configureDeviceUnlock)}
                      >
                        Enable Face ID / device unlock
                      </button>`
                    : html`<p>
                        This browser or device does not support encrypted
                        passkey unlock. Continue using your password.
                      </p>`
              }
            </div>`
          : modal === "leave"
            ? html`<form
                class="modal-form leave-form"
                onSubmit=${(e) => {
                  e.preventDefault();
                  if (!working) run(leaveChat)();
                }}
              >
                <p>
                  Leave <strong>${title}</strong> and remove this conversation,
                  private room keys, profile and drafts from this device?
                </p>
                <p class="field-note">
                  ${r.members?.[account] ? "Your access will be revoked. Remaining members must rotate the key before chatting again; old history becomes unavailable under this chat’s rotation policy. If you are the last member, the chat closes." : "Your pending admission will be withdrawn."}
                </p>
                <div class="modal-actions">
                  <button
                    type="button"
                    disabled=${working}
                    onClick=${() => setModal(null)}
                  >
                    Cancel</button
                  ><button class="danger" disabled=${working}>
                    ${working ? "Leaving…" : "Leave chat"}
                  </button>
                </div>
              </form>`
            : modal === "rotate"
              ? html`<form
                  class="modal-form rotation-form"
                  onSubmit=${(e) => {
                    e.preventDefault();
                    if (!working) run(rotate)();
                  }}
                >
                  <p>
                    Choose who keeps access to this chat. Unchecked members will
                    be removed.
                  </p>
                  ${rotationStale && html`<div role="alert" class="error">Room membership or keys changed. Review the current members before rotating.<button type="button" class="refresh-members" onClick=${() => openModal("rotate")}>Refresh members</button></div>`}
                  <div class="rotation-members">
                    ${Object.keys(r.members).map(
                      (a) =>
                        html`<label class="rotation-member" data-member=${a}
                          ><${Avatar} seed=${a} small=${true} /><span
                            ><strong
                              >${profileFor(r, a).nickname}${a === account ? " · You" : ""}</strong
                            ><small
                              >${a === account ? "Always included" : "Keep access"}</small
                            ><code>${a}</code></span
                          ><input
                            type="checkbox"
                            aria-label=${"Keep " + profileFor(r, a).nickname}
                            checked=${a === account || retained[a] === true}
                            disabled=${a === account || working}
                            onChange=${(e) => setRetained((previous) => ({ ...previous, [a]: e.target.checked }))}
                        /></label>`,
                    )}
                  </div>
                  <div class="rotation-warning">
                    <${Icon} name="shield" />
                    <p>
                      The old conversation will become unavailable to everyone.
                      This cannot erase copies other people have already saved.
                    </p>
                  </div>
                  <p class="selection-count">
                    ${Object.keys(r.members).filter((a) => a === account || retained[a]).length + " of " + Object.keys(r.members).length + " members will keep access."}
                  </p>
                  <button class="primary" disabled=${working || rotationStale}>
                    ${working ? "Rotating…" : "Rotate and clear history"}
                  </button>
                </form>`
              : modal === "profile"
                ? html`<form
                    class="modal-form profile-form"
                    onSubmit=${(e) => {
                      e.preventDefault();
                      if (!working) run(saveProfile)();
                    }}
                  >
                    <div class="profile-avatar">
                      <${Avatar} seed=${account} /><span
                        >Your profile in this chat</span
                      >
                    </div>
                    <label for="profile-nickname">Nickname</label
                    ><input
                      id="profile-nickname"
                      autofocus
                      maxlength="60"
                      placeholder=${memberName(account)}
                      value=${nickname}
                      onInput=${(e) => setNickname(e.target.value)}
                    /><label for="profile-description">Description</label
                    ><textarea
                      id="profile-description"
                      maxlength="500"
                      placeholder="A little about you (optional)"
                      value=${description}
                      onInput=${(e) => setDescription(e.target.value)}
                    />
                    <p class="field-note">
                      Saved only in your encrypted vault. While this chat is
                      open, your profile is shared through temporary encrypted
                      signals. Other rooms have separate profiles.
                    </p>
                    <button class="primary" disabled=${working}>
                      ${working ? "Saving…" : "Save profile"}
                    </button>
                  </form>`
                : modal === "create" || modal === "rename"
                  ? html`<form
                      class="modal-form"
                      onSubmit=${(e) => {
                        e.preventDefault();
                        run(async () => {
                          if (modal === "create") await create(name);
                          else {
                            const newTitle =
                              name.trim().slice(0, 80) ||
                              roomTitle(activeRoom, {});
                            await send(
                              "room-title",
                              { title: newTitle },
                              false,
                              activeRoom,
                              false,
                            );
                            await poll();
                            await save();
                            setModal(null);
                          }
                        })();
                      }}
                    >
                      <label for="chat-name">Chat name</label
                      ><input
                        id="chat-name"
                        autofocus
                        maxlength="80"
                        placeholder="e.g. Weekend plans"
                        value=${name}
                        onInput=${(e) => setName(e.target.value)}
                      />
                      <p class="field-note">
                        This name is shared with all participants using
                        encrypted chat metadata.
                      </p>
                      <button class="primary" disabled=${working}>
                        ${working ? "Please wait…" : modal === "create" ? "Create chat" : "Save name"}
                      </button>
                    </form>`
                  : modal === "join"
                    ? html`<form
                        class="modal-form"
                        onSubmit=${(e) => {
                          e.preventDefault();
                          run(() => join(joinLink))();
                        }}
                      >
                        <label for="join-link">Invitation link</label
                        ><textarea
                          id="join-link"
                          autofocus
                          required
                          placeholder="Paste your single-use invitation"
                          value=${joinLink}
                          onInput=${(e) => setJoinLink(e.target.value)}
                        />
                        <p class="field-note">
                          Your inviter will need to verify your fingerprint and
                          share the key.
                        </p>
                        <button
                          class="primary"
                          disabled=${working || !joinLink.trim()}
                        >
                          ${working ? "Joining…" : "Join chat"}
                        </button>
                      </form>`
                    : html`<div class="modal-form">
                        <p>
                          One person. One use. This invitation expires in 7
                          days.
                        </p>
                        <label for="invite-nickname"
                          >Nickname for the invited participant
                          (optional)</label
                        >
                        <input
                          id="invite-nickname"
                          maxlength="60"
                          value=${inviteNickname}
                          placeholder="e.g. Smiley Elephant"
                          onInput=${(e) => {
                            setInviteNickname(e.target.value);
                            setLink("");
                            setCopied(false);
                          }}
                        />
                        <button
                          class="primary"
                          disabled=${working}
                          onClick=${run(() => invite(inviteNickname))}
                        >
                          Generate invitation
                        </button>
                        <p class="field-note">
                          The nickname is encrypted in the invitation and can be
                          changed later in About me.
                        </p>
                        <label for="invite-link">Invitation link</label
                        ><textarea
                          id="invite-link"
                          readonly
                          value=${link}
                        /><button
                          class="primary"
                          disabled=${working || !link}
                          onClick=${run(async () => {
                            await navigator.clipboard.writeText(link);
                            setCopied(true);
                          })}
                        >
                          <${Icon}
                            name=${copied ? "check" : "link"}
                          />${copied ? "Copied" : "Copy invitation"}
                        </button>
                        <p class="field-note">
                          Verify the new member's fingerprint through an
                          independent channel before sharing the key.
                        </p>
                      </div>`
      }
    </${Dialog}>`
    }
  </div>`;
}
render(html`<${App} />`, document.getElementById("app"));
if ("serviceWorker" in navigator && import.meta.env.PROD)
  navigator.serviceWorker.register("/sw.js");
