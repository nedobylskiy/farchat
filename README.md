# FarChat

A compact multi-user end-to-end encrypted chat: Node.js 24+, Sequelize with SQLite or PostgreSQL, and a Preact progressive web app. Production traffic uses HTTPS polling every 2.5 seconds, without WebSockets. The server stores public cryptographic credentials, pseudonymous room membership, invitations, and encrypted events. It never receives message plaintext or private keys.

This is an initial implementation of a custom protocol, **without an independent cryptographic audit**. Audit the protocol and deployment before using it for sensitive information. It does not implement MLS or Signal.

## Run locally

```sh
npm ci
npm run build
npm start
# Open http://localhost:3000
```

Localhost is a secure context for Web Crypto and service workers. Use a modern browser with Ed25519 and X25519 Web Crypto support. For development, run `npm start` and `npm run dev` in separate terminals; Vite proxies API requests to the server.

Create or unlock a local vault with a password of at least 12 characters. Create a chat and share a single-use invitation. Following a link automatically resumes admission after the recipient creates or unlocks the local vault; no second **Join by link** click is needed. This password protects the recipient's device keys and is not a chat password. For manually pasted invitations, use **Join by link**. The inviter must still approve the request and share the key; the recipient sees **Waiting for approval** until then. Verify both parties' full **room fingerprints** through an independent channel. The server cannot recover a lost password or identity.

Pending invitations survive a refresh in the same tab via browser history state; their fragments are removed from the address bar and never sent to the HTTP server. After successful admission or dismissal, that temporary state is cleared. The client encrypts and saves its private room credential **before** submitting a one-time claim. If the reply is lost, unlocking again recovers the pending request through authenticated room access without claiming the link twice. Reopening a consumed link for a room already present in the local vault opens that room instead of replacing its keys. Wrong passwords keep the vault locked and preserve the invitation; expired links produce an explicit error.

If you forget the local vault password, choose **Forgot password? Reset this device** on the unlock screen and confirm **Delete local account**. This clears this site's encrypted vault in the current browser, including every local room identity, private key and saved profile, and reloads other open tabs. Stale tabs cannot save the deleted vault again. The reset preserves a pending invitation in the current tab, so you can create a new vault and continue joining. It does not leave rooms or delete server-side encrypted history. Old chat access cannot be restored by setting a new password; ask a participant for a fresh invitation.

## Multiple windows on one device

Windows in the same browser share the encrypted IndexedDB vault. A small BroadcastChannel notification prompts other unlocked windows to reload its encrypted contents; focus/visibility checks also recover missed notifications. No key, room ID or plaintext profile is placed in the notification. Local changes are merged against the last observed snapshot, and an atomic nonce comparison prevents concurrent writes from silently replacing each other. Independent new chats and local name/profile edits are retained, newer key epochs win over stale state, and removed chats cannot be resurrected by an old window. Unchanged polling snapshots are not rewritten. Separate browsers/devices still use their own account-file snapshots.

## Protogen stickers and app icons

The sticker button beside the composer opens six original FarChat protogen stickers: happy, laughing, loving, sad, surprised and angry. Selecting one sends a separate signed/encrypted `sticker` message and keeps any text draft. Replies also work with stickers. The immutable `farchat-protogen-v1` pack uses transparent WebP assets bundled with the app (about 170 KiB for all six); unsupported IDs never load external URLs. The entire pack is fetched together and displayed through local Blob URLs, so the server cannot infer the selected emotion from an individual asset request. Only the pack and sticker ID are inside the encrypted message.

The service worker precaches the complete pack and app icons for offline use. The approved first FC. design is used for the primary 512px PWA icon, 192px icon, maskable icon, Apple touch icon and PNG/ICO favicons. No external image host, fonts or sticker library is needed.

## Replies

A small reply button beside each incoming message selects it for a response. The composer shows the quoted text (or a voice/attachment label), with a cancel button. Send a text, voice message or file to include the reply. Reply drafts are isolated between rooms, cleared after a successful send, and discarded when their room keys change or the room is removed. The quoted message ID, room-local sender fingerprint and a short excerpt are inside the encrypted payload; the server sees no quote metadata. Received replies show a quote above the message, and tapping it scrolls to the original when it is loaded.

## Voice messages

Use the microphone button in the composer to record a voice message. Stop to preview it in the input area, listen before sending, or delete it and record again. Audio is sent only when you press **Send**; any typed text draft is kept separately. Incoming voice messages play inside message bubbles without autoplay. Microphone permission is requested only when recording starts and requires HTTPS (or localhost).

Recording uses the browser's built-in MediaRecorder with supported WebM/Opus, Ogg/Opus or MP4 audio, with a two-minute recording limit and a 4 MiB size limit. Microphone tracks are stopped after recording, cancellation or navigation; previews and playback object URLs are released on removal. Changing rooms, locking, leaving or changing encryption epochs discards an unsent recording. Recordings are held only in memory until sent, use the same signed AES-GCM group encryption as files, and are never uploaded as plaintext. The backend transports the extensible `voice` message type over the existing HTTPS API; no audio service or additional library is required.

## Face ID, fingerprint and device unlock

On a supported device, the first account-download screen offers **Enable Face ID / device unlock**. Existing accounts can enable or disable it through the shield button in the chat-list footer (**Device unlock**). The locked screen then shows **Unlock with Face ID / device**, alongside the password form. Enrollment and unlock require an explicit click; no biometric prompt runs automatically.

This uses a platform passkey with the WebAuthn PRF extension, required user verification, and a fresh random challenge for each assertion. The browser/OS chooses Face ID, a fingerprint or the device PIN; a website cannot insist on biometrics exclusively. The client checks origin, challenge, RP ID hash, credential ID, and user-presence/verification flags. A credential-specific 256-bit PRF output is domain-separated with HKDF-SHA-256 and encrypts the local vault decryption key using AES-256-GCM. A plain passkey signature, saved password, or unprotected decryption key is never used as a substitute. Devices without PRF continue to use the password.

Only the encrypted key wrapper, credential ID and public PRF input are stored in this browser's IndexedDB, separately from the password-encrypted vault. Nothing is sent to the chat server; biometric data stays with the device authenticator. The normal account file contains only the password-encrypted vault, so **keep the password for backup recovery and other devices**. Your OS may sync its passkeys; the FarChat key wrapper is local and is not exported. Disabling the feature deletes the wrapper, and resetting/replacing the account removes its binding atomically. Removing the passkey itself from the OS/password manager is a separate device setting. This protects locked local storage; unlocked application code and the device must still be trusted.

`npm run test:device` exercises a real Chromium virtual CTAP2 platform authenticator with PRF: enrollment, passwordless vault decryption, cancellation and password fallback, rejection of missing user verification, backup exclusion, disabling, import/reset cleanup and authenticators without PRF. `npm run test:worker:device` runs the same checks against the local Cloudflare Worker.

## Encrypted account files

The encrypted account download step appears automatically only when a new local vault is first initialized. Unlocking an existing vault, importing an account file and creating chats open the messenger directly. Use **Download account** in the chat-list footer at any time to update the copy. A new empty vault has no chat keys yet; its initial file alone cannot restore chats created later.

At sign-in, choose **Upload account file** and enter the password used when that file was downloaded. Restore against the same server deployment. Import happens entirely on the device: files and passwords are never uploaded. If a local vault already exists, explicitly confirm replacing it; the import does not merge accounts. The file must decrypt and pass validation before any local data is changed. Other tabs reload after replacement, and the imported local vault receives a fresh salt so stale writes cannot overwrite it. Pending invitations continue after import.

Files contain a versioned AES-256-GCM encrypted vault with PBKDF2-SHA-256 (600,000 iterations), including room-specific identities, current epoch keys, local chat titles and saved own profiles. No password or plaintext chat metadata appears in the file. Import checks the format, size (16 MiB maximum), authenticated ciphertext, room data, identity fingerprints and signing keys. Cached messages and remote profiles are discarded and retrieved through authenticated server access instead.

Each file is a snapshot. Download a new copy after creating/joining chats, rotating keys or changing saved profiles. Restoring a retained identity from an older file can catch up through the server's rotation notices and key envelopes; revocation or emergency deletion still applies. A file cannot recover a forgotten password. Downloaded snapshots retain the keys they contained at export; rotation cannot erase those copies remotely. Deleting the local vault does not delete downloaded copies. Keep them private and use a strong password.

## Short invitation links

New links use `https://your-host/#i=<43-character-token>`: only 47 characters after the origin, roughly 90–100 characters on a typical Workers hostname. The previous `#invite=...` format embedded JSON containing invitation data, the issuer's public signing/DH/post-quantum keys, and Ed25519 + ML-DSA signatures, then base64-encoded that JSON. That was approximately 12,000 characters. **Neither format contains the chat's epoch key or any private key.**

The new token is a URL-safe SHA-256 commitment to the complete canonical signed ticket. The backend stores a token-to-ticket index alongside the invitation it already stores. A client resolves it with `POST /api/invitations/resolve` and `{ "token": "..." }`, verifies that the returned ticket hashes to the token in the original link, and then checks the issuer fingerprint and both signatures. A malicious resolver cannot substitute another validly signed invitation without changing the link's commitment. The group key still arrives only after explicit approval through the hybrid DH/KEM envelope.

Resolution is read-only and never consumes an invitation; seven-day expiry and atomic single-use admission are enforced when joining. Possession of a token permits retrieval of public signed metadata, including for a spent or expired invitation while the record remains stored, but never grants access to keys, messages, or a roster. Rotation, departure, and emergency closure delete invitation mappings together with their tickets. Rate-limit the resolver and avoid logging request bodies. Tokens stay in URL fragments, not request paths or query strings; API responses are not cached.

Clients retain verified token-to-room associations in the encrypted local vault. These associations let an existing participant reopen a known chat, or recover a lost admission reply, even after rotation removes the public mapping. They do not bypass authenticated membership checks. Leaving a chat deletes its local associations with its private keys.

Existing long links remain accepted and keep their original expiry and single-use state. To share a short link, create a new invitation after updating the backend and client. The Node.js adapter adds an `inviteTokens` table; the Workers adapter creates `invite_tokens` on initialization. Existing room and invitation tables are preserved; no database reset is needed. Production installations using explicit migrations should create the additional table before switching application versions.

## Messenger interface

Opening a chat refreshes history without globally disabling its settings. API requests have a 30-second deadline covering both the connection and response body; a timeout reports a connection error and releases action buttons for retry. The details drawer explains when an action is still completing or the chat encryption key is unavailable. `node test/request-recovery.browser.mjs` (after a build) checks stalled reads, write timeouts and retry with a virtual browser clock.

The desktop layout has an independently scrolling conversation list and a chat pane. On phones, opening a chat switches to a separate conversation screen with a back button and browser Back navigation. The header contains the chat name and a right-hand menu for invitations, membership, room fingerprints, temporary descriptions, and key rotation. Message history scrolls inside the screen; the composer stays at the bottom and follows viewport changes, including supported mobile keyboard resizing.

Give a chat a name when creating it, or rename it from its menu. Names are **shared encrypted metadata**: any current member can rename the room, and all updated clients receive the same name. The server stores only signed ciphertext and supplies the latest name independently of history pagination. Retained clients republish the name under the new key after rotation. Existing custom local names are migrated when no shared name exists; deterministic fallback names do not overwrite an established shared title. Search uses the shared names. Message previews and per-chat drafts stay in memory and disappear when the app is locked or reloaded; the client does not persist plaintext history.

Circular SVG identicons are generated locally from room IDs and room-specific member fingerprints, without external requests or additional packages. They remain stable across reloads and name changes. Avatars are visual hints, not identity verification: compare full room fingerprints before sharing keys. Message timestamps are encrypted with their content, and the check mark means the message was stored by the server, not read by another member. Enter sends a message; Shift+Enter adds a line break. Text messages containing only one or two emoji appear as large stickers without a bubble. Unicode grapheme segmentation keeps families, skin tones, flags and keycaps together; three or more emoji or mixed text use the normal bubble. This is a display rule: messages retain the same signed encryption and history format.

Invitations optionally specify a nickname for the invited participant. In the invitation dialog, enter the nickname and click **Generate invitation** before copying. The nickname is encrypted with a fresh key, included in the signed invitation, and decrypted only by the joining client. A 43-character secret is appended to the URL fragment; it is never sent to the resolver or join API. Standard links remain unchanged; links with a nickname are 44 characters longer. The nickname is saved as the participant’s room-specific own profile before claiming, so it survives a lost response or reload. It can be changed later in **About me**. Existing members reopening a link keep their current profile.

## Pseudonymous room membership

Each new room or invitation admission uses an independently generated identity: separate signing keys, DH keys, post-quantum keys, and a random-looking fingerprint. There is no global user ID shared between rooms. The client keeps the association between its room identities only in its encrypted local vault. Unlocking the vault does not register or send a master identity to the server.

The server binds a credential to one room and rejects attempts to reuse it in another room. Membership, invitations, authorship, revocations, and key envelopes use these room-specific fingerprints. Public-key records accept only the four cryptographic fields (`sign`, `dh`, `kem`, `pq`); names, email addresses, and other profile fields are rejected. The interface generates friendly pseudonyms such as `Smiley Elephant` and `Jolly Seal` from independently random room credentials. The same credential gets a stable default nickname on every client; different rooms have separate identities and default nicknames. Full fingerprints remain available for verification and revocation. Nicknames can repeat or be changed and are not identity proofs.

**About me** opens a dedicated editor for a nickname (up to 60 characters) and an optional description (up to 500 characters). Your own settings are saved only in your encrypted local vault, separately for each room, so they survive locking and reloading. Received profiles stay in memory and are not saved to the vault. Clearing a nickname restores its generated default.

Edited profiles are signed, encrypted, and relayed as temporary signals to current members. They are never included in membership records, registration requests, or persistent server history. The relay retains the ciphertext for up to 30 seconds; while that chat is open and has a key, the client republishes its saved profile about every 20 seconds. After a sender leaves, a recipient reloads, or a signal expires, recipients fall back to the generated nickname until another signal arrives. Older clients can still read the description field. Reusing a nickname or identifying description in multiple rooms may voluntarily reveal a connection between them.

This provides **pseudonymity, not network anonymity**. The server still sees the membership graph within each room, public keys, IP addresses, request timing, sizes, event types, and routing. It may correlate rooms using network observations. Hiding this metadata requires a separate anonymity transport and additional protocol design.

### Existing installations

The new `credentialScopes` table is created automatically. Existing vaults remain readable: legacy room credentials are preserved to avoid losing access to messages or pending revocation notices. Previously shared identities cannot become unlinkable retroactively. To obtain separate identities for existing rooms, use a fresh browser profile or cleared vault, join with new invitations, verify the new room fingerprints, and revoke the old credentials. Existing database records and backups may retain historical links. New rooms always use fresh credentials.

## HTTPS and storage

| Variable              | Purpose                                                                     |
| --------------------- | --------------------------------------------------------------------------- |
| `PORT`, `HOST`        | Default: `3000`, `127.0.0.1`                                                |
| `SQLITE_PATH`         | Default: `farchat.sqlite`                                                   |
| `DATABASE_URL`        | `postgres://user:password@localhost/farchat`; enables PostgreSQL            |
| `TLS_CERT`, `TLS_KEY` | PEM file paths for built-in HTTPS                                           |
| `PUBLIC_ORIGIN`       | For example `https://chat.example.org`; checks request Origin               |
| `ADMIN_TOKEN`         | Independent, long random emergency deletion token                           |
| `NODE_ENV`            | `production` requires TLS or an HTTPS origin behind a trusted reverse proxy |

Set `PUBLIC_ORIGIN` in production. Use built-in HTTPS or a trusted HTTPS reverse proxy, keep the internal HTTP port private, and enable HSTS at the TLS terminator. Apply rate limits, connection limits, a 12 MiB body limit, timeouts, quotas, and restricted access to `/api/admin/`. Do not log request bodies, invitation links, `Authorization`, or `X-Farchat-Auth`. The invitation fragment is removed from the address bar as soon as it is read.

SQLite is intended for one server process. Use PostgreSQL for multiple processes; room mutations run in transactions with row locks. Production deployments should replace initial `sync()` schema creation with versioned migrations and add cleanup for expired invitations and unused credentials. PostgreSQL is configurable; the integration suite currently exercises SQLite.

Temporary signals are held by a single process. Multiple processes need an ephemeral pub/sub relay for these signals.

## Cloudflare Workers

Workers is an additional deployment mode. The Node.js + Sequelize + SQLite/PostgreSQL server remains available. Both runtimes use the same HTTP validation and cryptographic protocol handlers.

The Worker serves the built PWA through a static assets binding and routes API requests to a SQLite-backed Durable Object. Sequelize, native SQLite modules, Node HTTP servers, and external PostgreSQL connections are not included in the Worker bundle. Durable Object storage persists credentials, pseudonymous membership, encrypted history, replay nonces, and revocation notices across restarts.

```sh
npm ci
npm run worker:dev        # Build the PWA and start local Wrangler, usually on :8787
npm run worker:check      # Build and validate the deployment without uploading it
npm run test:worker      # Exercise the bundled Worker in the local Cloudflare runtime
npm run test:worker:browser # Run the full browser scenario against local Wrangler
```

For deployment, select your Cloudflare account, review `wrangler.jsonc`, and run:

```sh
npx wrangler login
npm run worker:deploy
# Optional: enable the operator's emergency deletion endpoint.
# Enter a long random token at Wrangler's hidden prompt.
npx wrangler secret put ADMIN_TOKEN
```

The configuration includes the `CHAT` Durable Object binding, its initial SQLite migration, and the `ASSETS` binding for `dist/`. Cloudflare handles HTTPS. Requests default to a same-origin check; optionally set `PUBLIC_ORIGIN` as a Worker variable for a specific public origin. Keep secrets out of `wrangler.jsonc`; local secrets can be supplied in the ignored `.dev.vars` file.

The default `wrangler.jsonc` does not set a custom CPU limit and can be submitted to a Workers Free account. Cloudflare rejects any explicit `limits.cpu_ms` setting on Free, even when it would otherwise fit a platform limit (API error `100328`). If a dashboard build failed with that error, rebuild the latest commit using `npm run worker:deploy` or the default `npx wrangler deploy` command.

For Workers Paid, `npm run worker:deploy:paid` uses `wrangler.paid.jsonc` with a 30,000 ms CPU limit. Both configurations target the same Worker name, Durable Object class, binding, and migration, so selecting the paid configuration does not create a separate application or intentionally reset storage. Keep those shared settings synchronized when editing the files, and do not select the paid configuration on Free.

Removing the explicit limit fixes deployment validation; it does not increase Free runtime quotas. Post-quantum verification and large attachments may exceed available CPU, storage, or request budgets. Review Cloudflare billing and platform limits and verify real workloads on the selected plan. The local runtime validates API and storage behavior but does not reproduce production quotas or billing.

### Persistence and limits

This initial adapter uses **one Durable Object per deployment**, named `deployment-v1`, as the transaction coordinator. All API requests are serialized through that object. This gives atomic invitation claims, credential scopes, message deduplication, and key rotation; it is a throughput bottleneck and is intended for modest deployments. Horizontal distribution across rooms needs a separate coordination design. Do not rename the object, binding, or class as a way to upgrade storage: doing so can detach existing data.

Cryptographic validation completes before any writes are applied. Successful changes are committed together with `transactionSync()`. Failed claims, duplicate messages, and rejected rotations cannot partially modify state. Temporary profile ciphertext stays only in that object's memory and may disappear on eviction or restart; it is never written to durable storage.

Encrypted JSON values are split into 128 KiB text chunks to stay below SQLite cell/row limits, including for 4 MiB file attachments. History pages contain up to 100 events and target an 8 MiB response budget; a single larger valid event is still returned. The client continues using the last received event ID. Requests retain the common 12 MiB limit. Large histories and frequent 2.5-second polling incur Durable Object request and SQL read/write charges.

Wrangler keeps local state in `.wrangler/`; production data is stored by Cloudflare. These databases are **separate from Node.js SQLite/PostgreSQL**. Automatic migration between deployment modes is not implemented. Use a new room for a new installation, or implement and verify a dedicated migration before switching an existing chat's origin. Durable Object persistence and provider backups do not guarantee physical deletion of older keys or data.

Apply Cloudflare rate limits and access restrictions, particularly to the admin endpoint. No deployment is performed by the test or dry-run commands.

## Protocol

- **Room identity:** Ed25519 + ML-DSA-65 dual signatures; X25519 + ML-KEM-768 key exchange. A credential fingerprint is SHA-256 of the canonical public-key JSON. Each room gets an independent key set.
- **Epoch key:** a client generates 32 random bytes. AES-256-GCM uses a random 96-bit nonce per event. Authenticated context binds the protocol version, room, epoch, sender, event ID, and type. Both signature algorithms authenticate the ciphertext and context.
- **Key delivery:** the sender uses an ephemeral X25519 key pair and the recipient's static X25519 and ML-KEM-768 public keys. HKDF-SHA-256 combines both shared secrets with the envelope context to derive an AES-256-GCM wrapping key. The envelope is signed and bound to one recipient, room, and epoch.
- **Invitations:** signed ID, room, epoch, issuer, and expiry. Default and maximum lifetime: 7 days. Existing signed links keep their original expiry; extending the policy does not extend previously issued links. The client checks the signature and issuer fingerprint. The server checks membership, signature, epoch, and expiry. The first claim atomically consumes the link and creates a pending request. The issuer verifies the claimant's fingerprint and explicitly approves key delivery. A stolen link can be claimed first; out-of-band verification is essential.
- **Admission:** any current member can create an invitation and share the current key. The issuer of a particular invitation approves its request. New members can read existing messages from the current epoch.
- **Request authentication:** dual signatures bind the HTTP method, complete path/query, JSON body, room credential, timestamp, and nonce. The acceptance window is 60 seconds; used nonces are persisted. Client clocks must be synchronized. Message IDs are unique per room and sender.
- **Extensible events:** `text`, `file`, and temporary `profile` are implemented. Unknown types are displayed as signals. Files up to 4 MiB are encrypted together with their names and carried as base64 inside encrypted events. Streaming and resumable uploads are not implemented.

Classical primitives use Web Crypto in Node.js and browsers. `@noble/post-quantum` supplies ML-KEM and ML-DSA because browsers do not expose a portable native post-quantum API. The server never decrypts content. The client JavaScript, including post-quantum cryptography, is approximately 22 KiB gzip; see `npm run build` for the current size.

## Rotation and compromise

**Rotate key** opens a separate selection window. Checked members keep access, unchecked members are excluded, and your own checked box is disabled because you cannot exclude yourself. Everyone is initially checked. Each row shows the nickname, identicon, and full fingerprint; use fingerprints to distinguish identities. If membership or the epoch changes while the window is open, submission is disabled until you refresh and review the selection. Any member can initiate this rotation. The client signs a rotation notice, generates a new key, and wraps it separately for every remaining member. The server atomically advances the epoch, removes excluded members, invalidates old invitations and pending requests, and deletes old key envelopes. Self-exclusion is rejected. Concurrent rotations are checked against the current epoch; only one succeeds.

Old message ciphertext remains on the server without re-encryption. Honest clients delete the old key and local conversation when they observe the new epoch. Offline clients do so after synchronization; deletion cannot occur while they are disconnected. Rotation cannot erase copied messages, keys, files, or backups.

A revoked credential receives a persistent signed `rotation` notice in a `{revoked: true, rotation: ...}` response, even after later rotations or server restarts. It receives no new key envelopes, history, or current roster. After verification the client removes the room, its key, and its private room credential from the local vault. Requests using that credential cannot write to the room. Retained members receive the latest rotation notice and current key envelope separately from history pagination, regardless of the `after` cursor. Explicit admission through a new invitation clears an existing revocation for that credential.

An operator can permanently close a room and delete its encrypted history and envelopes:

```sh
curl https://chat.example.org/api/admin/compromise \
  -H "Authorization: Bearer $ADMIN_TOKEN" \
  -H 'Content-Type: application/json' \
  --data '{"room":"ROOM_ID"}'
```

Clients delete the local room on their next synchronization. This is a trusted operator command, not cryptographic evidence of compromise. Create a new room to continue chatting.

## Leaving a chat

Select **Leave chat** from the chat details menu and confirm in the separate window. A signed departure removes server membership and clears the conversation, room private keys, own profile, and draft from the local encrypted vault. Another session using the same room credential receives a persistent signed departure notice and also removes its local copy on synchronization. A pending applicant can withdraw without causing a key rotation.

For an admitted member's departure, the server invalidates outstanding invitations and pending requests, deletes old key envelopes, clears temporary signals, and blocks messages, profile signals, invitations, and approvals under the old epoch. The remaining clients verify the signed departure and automatically rotate the key. The **new key is generated by a remaining member**, not by the departing member. Concurrent rotations are still checked atomically. Until a remaining client completes this process, the chat cannot accept new content. Under the existing rotation policy, old history becomes unavailable to the remaining clients too; copies outside the app cannot be erased.

When the last admitted member leaves, the room closes permanently and its encrypted events are deleted. Signed departure receipts remain available to authenticate cleanup in other sessions. Retrying a confirmed leave is idempotent, and rejoining later requires a fresh invitation and explicit approval. A rotation or departure can invalidate an invitation before its seven-day expiry. Server credential-scope records remain pseudonymous and are not repurposed for another room.

## Verification

```sh
npm test
npx playwright install chromium
npm run test:browser
# Or use an existing browser: CHROMIUM_PATH=/usr/bin/chromium npm run test:browser
```

The cryptographic and API suites cover dual signatures, hybrid key wrapping, context binding, invitations, encrypted files, nonce replay, rotation, exclusion, emergency deletion, missed epochs, history pagination, durable offline revocation, stale invitations, readmission, tampered notices, concurrent rotations, and room-identity isolation.

The Worker runtime suite additionally checks concurrent invitation claims, persistent rotation and revocation after a runtime restart, nonce replay, encrypted 4 MiB file storage, transient profile loss on restart, emergency deletion, origin enforcement, and request size limits.

The browser suite also checks shared chat-name privacy, convergence and persistence, stable avatars, mobile list/thread navigation, independent scrolling, composer placement in short viewports, draft isolation between chats, generated nicknames, profile editing and encrypted persistence, temporary profile delivery without plaintext API/database records, profile separation between rooms, checkbox revocation, stale rotation selections, automatic joining after vault creation/unlocking, same-tab refresh recovery, repeated links, wrong passwords, expired invitations, recovery when a successful one-time claim loses its HTTP reply, seven-day invitations, voluntary leave and cancellation, synchronized cleanup in another tab, automatic rekey by a remaining member, closing the last member’s room, short-link integrity and read-only lookup, legacy long links, and lost-reply recovery after a rotation removes the short mapping.

The browser suite uses independent browser profiles. It tests bidirectional chat, attachments, reloads, missed rotations while offline, delayed revocation, deletion from the encrypted vault, mobile layout, offline application loading, and independent identities across rooms.

## Security boundaries

E2E protects content from the storage server only when client code and devices are trusted. A malicious server may delay or hide events, split clients' views of membership, or deny service. Full membership consensus, key transparency, and a cryptographically verified epoch log are not implemented. Verify room fingerprints independently, including the inviter's fingerprint.

A PWA served by a compromised host can steal keys after unlocking. CSP and vault encryption do not prevent malicious application updates. Untrusted hosting requires an independently signed or verified client and a separate trusted update channel. XSS, malicious extensions, a compromised OS, and access to an unlocked device are outside the E2E guarantees.

Private keys and current epoch keys are encrypted in IndexedDB using PBKDF2-SHA-256 (600,000 iterations, a random salt) and AES-GCM. Message history and descriptions are not persisted as plaintext by the client; history is fetched from the server. **Lock** reloads the page. JavaScript, IndexedDB, and SSD storage cannot guarantee physical key erasure. Automatic idle locking, identity transfer, and backup export are not implemented.

The hybrid construction addresses recording traffic for future quantum analysis. Static recipient keys and a shared epoch key do not provide per-message forward secrecy: later compromise of recipient private keys can decrypt previously recorded key envelopes. There is no double ratchet, MLS, or automatic recovery after compromise. Recovery requires excluding compromised room identities, creating fresh credentials where needed, and rotating through a trusted member.

The service worker caches the application shell and static assets, never API responses. Offline operation is limited to that shell. Attachments download as files without HTML previews; opening them in external applications still requires trust in their sender.
