import { h, render } from "preact";
import { useState, useEffect } from "preact/hooks";
import htm from "htm";
import * as C from "../shared/crypto.js";
import * as storage from "./storage.js";
import { verifyRotation } from "../shared/rotation.js";
import "./style.css";
const html = htm.bind(h);
let legacyIdentity,
  vaultKey,
  salt,
  state = { rooms: {} },
  activeRoom = "",
  busy = false;
let redraw = () => {};
const incoming = location.hash.startsWith("#invite=")
  ? location.hash.slice(8)
  : null;
if (incoming) history.replaceState(null, "", location.pathname);
async function save() {
  const durable = {
    rooms: Object.fromEntries(
      Object.entries(state.rooms).map(([id, r]) => [
        id,
        {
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
  await storage.put({
    salt: C.b64(salt),
    box: await C.encrypt(
      vaultKey,
      { ...(legacyIdentity ? { who: legacyIdentity } : {}), state: durable },
      { vault: 1 },
    ),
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
  const r = await fetch(path, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    cache: "no-store",
  });
  const value = await r.json();
  if (!r.ok) throw Object.assign(Error(value.error), { status: r.status });
  return value;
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
async function send(type, value, signal = false) {
  const r = state.rooms[activeRoom];
  const { identity: who, account } = r?.credential || {};
  if (!r?.key) throw Error("Waiting for a key");
  const context = {
    v: 1,
    room: activeRoom,
    epoch: r.epoch,
    from: account,
    id: C.id(),
    type,
  };
  const box = await C.encrypt(C.unb64(r.key), value, context);
  await api("/api/rooms/" + activeRoom, {
    action: signal ? "signal" : "send",
    message: { context, box, signature: await C.sign(who, { context, box }) },
  });
  await poll();
}
async function poll() {
  if (busy || !vaultKey || !activeRoom) return;
  busy = true;
  const room = activeRoom;
  try {
    const local = state.rooms[room];
    const { identity: who, account } = local.credential;
    const data = await api(
      "/api/rooms/" + room + "?after=" + (local.cursor || 0),
    );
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
    if (data.epoch > 1)
      await verifyRotation(data.rotation, {
        room,
        epoch: data.epoch,
        members: local.members,
      });
    if (data.epoch < local.epoch) throw Error("Epoch rollback detected");
    if (data.epoch > local.epoch) {
      local.key = null;
      local.messages = [];
      local.profiles = {};
      local.epoch = data.epoch;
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
          if (p.context.type === "profile")
            local.profiles = { ...local.profiles, [event.from]: value.text };
        }
      }
    }
    // Messages are displayed in memory; persist only keys, membership and cursor reset.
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
function App() {
  const [unlocked, setUnlocked] = useState(false),
    [password, setPassword] = useState(""),
    [error, setError] = useState(""),
    [text, setText] = useState(""),
    [link, setLink] = useState(""),
    [working, setWorking] = useState(false),
    [, tick] = useState(0);
  redraw = (e) => {
    if (e) setError(e);
    tick((n) => n + 1);
  };
  const run = (fn) => async () => {
    setWorking(true);
    setError("");
    try {
      await fn();
      redraw();
    } catch (e) {
      setError(e.message);
    } finally {
      setWorking(false);
    }
  };
  useEffect(() => {
    if (!unlocked) return;
    const timer = setInterval(poll, 2500);
    return () => clearInterval(timer);
  }, [unlocked]);
  const r = state.rooms[activeRoom];
  const { identity: who, account } = r?.credential || {};
  async function unlock() {
    if (password.length < 12)
      throw Error("Use a password with at least 12 characters");
    const stored = await storage.get();
    salt = stored ? C.unb64(stored.salt) : C.random(16);
    vaultKey = await C.passwordKey(password, salt);
    if (stored) {
      const v = await C.decrypt(vaultKey, stored.box, { vault: 1 });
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
    await save();
    setPassword("");
    setUnlocked(true);
    activeRoom = Object.keys(state.rooms)[0] || "";
    await poll();
  }
  async function create() {
    const credential = await newCredential();
    const result = await api("/api/rooms", {}, credential);
    state.rooms[result.room] = {
      credential,
      epoch: 1,
      key: C.b64(C.random()),
      messages: [],
      members: { [credential.account]: credential.identity.pub },
      cursor: 0,
    };
    activeRoom = result.room;
    await save();
    await poll();
  }
  async function join() {
    const raw = incoming || prompt("Paste an invitation link");
    if (!raw) return;
    const encoded = raw.includes("#invite=") ? raw.split("#invite=")[1] : raw;
    const ticket = JSON.parse(
      new TextDecoder().decode(C.unb64(decodeURIComponent(encoded))),
    );
    if (
      (await C.fingerprint(ticket.pub)) !== ticket.data.issuer ||
      ticket.data.expires < Date.now() ||
      !(await C.verify(ticket.pub, ticket.data, ticket.signature))
    )
      throw Error("Invalid invitation");
    const credential =
      state.rooms[ticket.data.room]?.credential || (await newCredential());
    const { room } = await api("/api/join", { ticket }, credential);
    state.rooms[room] = {
      credential,
      epoch: ticket.data.epoch,
      key: null,
      cursor: 0,
      messages: [],
      members: { [ticket.data.issuer]: ticket.pub },
    };
    activeRoom = room;
    await save();
  }
  async function invite() {
    if (!r.key) throw Error("No key available");
    const data = {
      v: 1,
      id: C.id(),
      room: activeRoom,
      epoch: r.epoch,
      issuer: account,
      expires: Date.now() + 15 * 60000,
    };
    const ticket = { data, pub: who.pub, signature: await C.sign(who, data) };
    await api("/api/rooms/" + activeRoom, { action: "invite", ticket });
    setLink(
      location.origin +
        "/#invite=" +
        encodeURIComponent(C.b64(C.enc.encode(JSON.stringify(ticket)))),
    );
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
    const input = prompt(
      "Room fingerprints to exclude (comma-separated). Leave empty to rotate only.",
      "",
    );
    if (input === null) return;
    const exclude = input
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    if (exclude.includes(account)) throw Error("You cannot exclude yourself");
    const key = C.random(),
      epoch = r.epoch + 1;
    const envelopes = await Promise.all(
      Object.entries(r.members)
        .filter(([a]) => !exclude.includes(a))
        .map(([a, p]) => envelope(activeRoom, epoch, a, p, key)),
    );
    await api("/api/rooms/" + activeRoom, {
      action: "rotate",
      rotation: await (async () => {
        const data = {
          v: 1,
          type: "rotation",
          room: activeRoom,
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
    await save();
    await poll();
  }
  async function file(e) {
    const f = e.target.files[0];
    if (!f) return;
    if (f.size > 4 * 1024 * 1024) throw Error("Maximum file size: 4 MiB");
    await send("file", { name: f.name, data: C.b64(await f.arrayBuffer()) });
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
  return html`<div class="layout">
    <aside>
      <a class="brand" href="/">◈ FarChat</a>
      <p class="muted">Private conversations.<br />Keys stay with members.</p>
      ${
        unlocked &&
        html`<button disabled=${working} onClick=${run(create)}>
            ＋ New chat</button
          ><button disabled=${working} onClick=${run(join)}>
            Join by link
          </button>
          <nav>
            ${Object.keys(state.rooms).map(
              (room) =>
                html`<button
                  class=${activeRoom === room ? "selected" : ""}
                  onClick=${run(async () => {
                    activeRoom = room;
                    setLink("");
                    await poll();
                  })}
                >
                  # ${room.slice(0, 10)}
                </button>`,
            )}
          </nav>
          <small>Your room fingerprint</small><code>${account}</code
          ><button onClick=${() => location.reload()}>Lock</button>`
      }
    </aside>
    <main>
      <header>
        <div>
          <small>END-TO-END ENCRYPTED · HYBRID PQ</small>
          <h1>
            ${unlocked ? (activeRoom ? "Secure chat" : "Your space") : "Unlock FarChat"}
          </h1>
        </div>
        <span class="badge">HTTPS · no WebSockets</span>
      </header>
      ${error && html`<p role="alert" class="error">${error}</p>`}${
        !unlocked
          ? html`<section class="welcome">
              <span class="symbol">◈</span>
              <h2>Keep the conversation between you</h2>
              <p>
                Your password protects keys on this device. Keep it safe: the
                server cannot recover it.
              </p>
              <form
                onSubmit=${(e) => {
                  e.preventDefault();
                  run(unlock)();
                }}
              >
                <label
                  >Local vault password<input
                    type="password"
                    minlength="12"
                    autocomplete="current-password"
                    value=${password}
                    onInput=${(e) => setPassword(e.target.value)}
                    required /></label
                ><button class="primary" disabled=${working}>
                  ${working ? "Preparing keys…" : "Create vault / unlock"}
                </button>
              </form>
              <small
                >Your device and the application code must be trusted.</small
              >
            </section>`
          : !r
            ? html`<section class="welcome">
                <h2>Start a conversation</h2>
                <p>Create a chat or use a member’s single-use invitation.</p>
              </section>`
            : html`<div class="toolbar">
                  <span
                    >Epoch ${r.epoch} · ${Object.keys(r.members || {}).length}
                    members ·
                    ${r.key ? "Key received" : "Waiting for approval"}</span
                  ><button disabled=${working || !r.key} onClick=${run(invite)}>
                    Invite</button
                  ><button disabled=${working || !r.key} onClick=${run(rotate)}>
                    Rotate key</button
                  ><button
                    disabled=${working || !r.key}
                    onClick=${run(async () => {
                      const info = prompt(
                        "Public description (expires after 30 seconds)",
                      );
                      if (info !== null)
                        await send(
                          "profile",
                          { text: info.slice(0, 500) },
                          true,
                        );
                    })}
                  >
                    About me
                  </button>
                </div>
                ${link && html`<section class="notice"><b>Single-use link · 15 minutes</b><textarea readonly value=${link}></textarea><button onClick=${run(() => navigator.clipboard.writeText(link))}>Copy</button></section>`}${(
                  r.pending || []
                ).map(
                  (p) =>
                    html`<section class="notice">
                      <p>Join request: <code>${p.account}</code></p>
                      <button
                        disabled=${working}
                        onClick=${run(() => approve(p))}
                      >
                        Verify fingerprint and share key
                      </button>
                    </section>`,
                )}
                <details>
                  <summary>Room pseudonyms and fingerprints</summary>
                  ${Object.keys(r.members || {}).map((a) => html`<p><code>${a}</code> ${r.profiles?.[a] || ""}</p>`)}
                </details>
                <section class="messages" aria-live="polite">
                  ${!r.messages.length && html`<p class="empty">${r.key ? "Encrypted messages will appear here" : "The inviter needs to share the key with you"}</p>`}${r.messages.map((m) => html`<article class=${m.from === account ? "mine" : ""}><small>${m.from === account ? "You" : "Member " + m.from.slice(0, 8)}</small>${m.type === "file" ? html`<button onClick=${() => download(m)}>↓ ${m.name}</button>` : html`<p>${m.type === "text" ? m.text : "Signal: " + m.type}</p>`}</article>`)}
                </section>
                <form
                  class="composer"
                  onSubmit=${(e) => {
                    e.preventDefault();
                    run(async () => {
                      if (text.trim()) {
                        await send("text", { text });
                        setText("");
                      }
                    })();
                  }}
                >
                  <label class="attach"
                    >＋<input
                      aria-label="Attach a file"
                      type="file"
                      disabled=${working || !r.key}
                      onChange=${(e) => run(() => file(e))()} /></label
                  ><input
                    aria-label="Message"
                    placeholder="Write a message…"
                    maxlength="20000"
                    value=${text}
                    onInput=${(e) => setText(e.target.value)}
                    disabled=${!r.key}
                  /><button class="primary" disabled=${working || !r.key}>
                    Send
                  </button>
                </form>`
      }
      <footer>
        FarChat · X25519 + ML-KEM-768 · AES-256-GCM · Ed25519 + ML-DSA-65
      </footer>
    </main>
  </div>`;
}
render(html`<${App} />`, document.getElementById("app"));
if ("serviceWorker" in navigator && import.meta.env.PROD)
  navigator.serviceWorker.register("/sw.js");
