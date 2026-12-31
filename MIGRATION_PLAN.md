# Migration Plan: Jazz Classic (Oracle) → Jazz 2 on Cloudflare Free Tier

**Status: revised v2 — decisions locked**

This replaces the earlier draft. All superseded ideas (push notifications, data migration, multi-room UI, paid-tier planning, and the separate §7 review) have been folded in or removed.

---

## 0. Locked decisions

1. **Blob storage: R2 free tier.** Images are encrypted client-side and stored in R2 under deterministic keys. R2 is within Cloudflare's free tier (10 GB storage). Cloudflare requires a payment method on file to enable R2, but expected usage is far below free limits. If a card on file is unacceptable, the only fallback is `{ blobs: "sqlite" }`, which weakens DO space reclamation and is not the recommended path.
2. **No notifications at all.** Remove Web Push, VAPID keys, push subscriptions, service-worker `push`/`notificationclick` handlers, notification permission UI, app badges, desktop tab blinking, periodic background sync, and all notification settings/UI. Read receipts and delivery indicators remain part of the chat UI; they are message state, not OS notifications.
3. **Single active room per device.** There is no room list or room picker. Creating a new chat generates a new 12-word seed and replaces the active local room; the old server room remains accessible only if the user saved its seed/invite URL.
4. **Delete-all keeps the room.** "Delete all messages" clears messages, read receipts, and images, increments a room `deleteEpoch`, and leaves the room, seed, and invite link usable for future messages. Any seed holder may delete, matching the open-room capability model.
5. **Clean start, same domain, full replacement.** No Classic → Jazz 2 data migration, no alias migration, no old-room import. The new app replaces the old app on the existing production origin. Old local data/caches/service worker are cleaned up by the new app; old `?room=` links redirect to the new home screen. Old relay/worker infrastructure is retired after a short transition window for cached old clients.
6. **Cloudflare Free tier only.** Expected usage is roughly 1–2 messages per month, so daily request/row/duration caps are not a capacity concern. Do not build paid-plan fallbacks, per-message budget spreadsheets, or aggressive free-tier optimization. Phase 0 still does one smoke check that the Jazz 2 Worker actually deploys and serves sync/API on the Free plan (Worker bundle size and per-request CPU are platform constraints independent of message volume).
7. **Seed E2EE is app-layer.** Jazz 2's membership-key E2EE does not map cleanly to "the 12-word seed is the room key." Derive room auth, lookup, and encryption keys from the seed client-side; the Worker never receives the seed or encryption key.
8. **Invite URL + seed entry are equivalent.**
   - Invite URL: `https://<same-origin>/chat#v=1&r=<roomId>&k=<base64url(seedEntropy)>`
   - Seed entry: user types the 12 words; Worker resolves `seedLookup → roomId` via D1.
   - `#k` is the 16-byte BIP-39 entropy. It is functionally equivalent to the 12-word seed (the words can be reconstructed from it); do not describe it as lower-risk.
   - No key material in query strings, paths, logs, analytics, or push payloads (push is removed anyway).

---

## 1. Target architecture

```text
PWA (Next.js static export, same origin)
  ├─ Jazz 2 local-first client (IndexedDB + WASM shared worker, with fallback if SharedWorker unsupported)
  ├─ Seed-derived encryption/auth
  ├─ No notifications/push code
  └─ Serwist service worker (app shell + WASM/chunk cache only)
          │ HTTPS + WebSocket  /jazz
          │ HTTPS              /api/*
          ▼
Cloudflare Worker "solo" (Free plan, same origin as PWA)
  ├─ Jazz 2 backend: jazzWorker
  │    ├─ JazzCore    Durable Object (SQLite)  ← rows, metadata, sync
  │    └─ JazzBackend Durable Object (SQLite)  ← HTTP stream fallback
  ├─ /api/rooms, /api/rooms/:id/join
  ├─ /api/rooms/:id/messages, /api/rooms/:id/messages/:messageId
  ├─ /api/rooms/:id/messages/:messageId/image
  └─ (no /trigger-push, /vapid-public-key, /room-alias)
          │
          ├─ R2 bucket "solo-media"  ← encrypted images only
          └─ D1 database "solo-db"    ← seedLookup → roomId, roomId → authHash
```

Deployment requirements:

- Serve the static export and API from the **same origin** using Cloudflare Workers Assets (or Pages + Worker routes on the same domain). Keep the existing production origin.
- Use `serverUrl: "/jazz"` in the Jazz client.
- `wrangler.jsonc` requirements:
  - `compatibility_date >= 2025-09-15`
  - `compatibility_flags: ["nodejs_compat"]`
  - `new_sqlite_classes: ["JazzCore", "JazzBackend"]`
  - `store: durableObjects({ binding: env.JAZZ, lifecycle: "hibernate" })`
  - R2 binding, D1 binding
- Remove the old `solo-push` worker routes/domain and VAPID secrets from the new deployment. Keep the old relay available only for the short cutover transition if needed by cached old clients.

---

## 2. Room model and join flow

### Single-room lifecycle

- On first launch, show create/join screen.
- **Create:** generate a new 12-word BIP-39 seed, derive values, call Worker `POST /api/rooms`, store roomId/seed locally, show seed once with a "I saved it" confirmation, then open the chat.
- **Join by invite URL:** parse `#v=1&r=<roomId>&k=<entropy>`, derive keys, call `POST /api/rooms/:roomId/join`, persist roomId/seed locally, scrub the fragment from the address bar.
- **Join by seed:** normalize/validate 12 words, derive `seedLookup` + `roomAuthToken`, call `POST /api/rooms/join` with `seedLookup`; Worker resolves `roomId`, verifies auth, sets an HttpOnly session cookie, returns `roomId`; persist locally.
- Creating/joining a room requires network access (D1 lookup + cookie session). Once joined, sending messages, read receipts, and image upload/decryption are local-first and sync automatically when online.
- **New chat while in a room (implemented):** confirm that the current room will be replaced locally and that the old room is only recoverable with its saved seed/invite URL. Create the new room, clear the old local Jazz store, persist the new room/seed, mark the new seed pending, and reload. The old server room is not automatically deleted; use delete-all before leaving if the user wants its content removed. New chat is blocked while deletions are queued for the current room.
- **Offline delete queue (implemented):** single-message delete and delete-all requests use a small durable `localStorage` outbox (`solo-outbox-v1`) with idempotent request IDs and automatic retry on `online` events / a 5-second interval. Local UI hides deleted items immediately and persists hidden state across reloads. Delete-one completes when the server returns success/404 and the row disappears from sync; delete-all hides all messages, disables sending until it completes, then resets local Jazz storage and reloads. Create/join are not queued offline.

### Key derivation (client-side only)

From the BIP-39 12-word mnemonic:

1. Normalize with NFKD, trim/collapse whitespace, lowercase English words; validate checksum with `@scure/bip39`.
2. Convert to 16-byte entropy with `mnemonicToEntropy`.
3. Derive domain-separated values with HKDF-SHA-256:

| Derived value | Purpose | Sent to server? |
|---|---|---|
| `seedLookup = HKDF(entropy, info="solo/v1/seed-lookup")` | Resolve seed → roomId in D1 | Yes, as an opaque lookup key |
| `roomAuthToken = HKDF(entropy, info="solo/v1/room-auth")` | Authorize join/delete/image API calls | Yes, over TLS; server stores only `SHA-256(roomAuthToken)` |
| `encryptionKey = HKDF(entropy, info="solo/v1/encryption-key", salt=roomId)` | Encrypt/decrypt message text | **Never** |
| `imageKey = HKDF(encryptionKey, info="solo/v1/image-key")` | Encrypt/decrypt image bytes | **Never** |

- All outputs encoded as fixed-length base64url/hex; publish test vectors for normalization, entropy conversion, and each derived value.
- `roomId` is a server-created UUID stored in D1 alongside `seedLookup` (unique) and `authHash`. If Jazz 2 supports client-supplied row IDs, deterministic roomId from the seed can be evaluated in Phase 0, but it is not required.
- D1 stores only:
  - `rooms(room_id PK, seed_lookup UNIQUE, auth_hash, created_at)`
  - `sessions(session_hash PK, room_id, created_at, expires_at)` with indexes on `room_id` and `expires_at` (migration `0002_sessions.sql`)
  - No aliases, no push subscriptions, no per-message rows.
- D1 auth mappings must be read from primary (do not enable read replication for these lookups) or use D1 Sessions API; create/join must be idempotent and handle concurrent duplicate create via the unique constraint and auth-hash check.
- Worker logs must never contain seeds, entropy, `k`, auth tokens, or plaintext. Do not log Authorization headers.

### Auth and room account (implemented and verified in Phase 0)

- **No device accounts and no `roomMembers` table.** A room is one Jazz backend-auth user whose `userId` is the `roomId`; every device with the seed authenticates as that same room account.
- Client calls Worker create/join with the seed-derived `roomAuthToken` in the JSON body (`POST /api/rooms`, `/api/rooms/join`, or `/api/rooms/:roomId/join` with `{ authToken }` for invite URLs). Worker verifies the token hash in D1, calls `jazz.createAccountFor(roomId)`, then creates a random 256-bit opaque session ID stored as `SHA-256(sessionId)` in `sessions` with a 180-day expiry and sets an HttpOnly `SameSite=Strict` cookie `solo_session=<sessionId>`. The seed-derived token is never placed in a cookie.
- `authenticate(request)` verifies the session cookie (or `Authorization: Bearer <sessionId>` for non-browser/test clients) against `sessions` and returns `{ userId: roomId, expiresAt }`. Expired sessions are rejected and deleted. The client refreshes Jazz after create/join so `/jazz` sync uses that session cookie.
- `POST /api/session/logout` deletes the current session hash and clears both `solo_session` and the legacy `solo_room` cookie. Legacy `solo_room` cookies are no longer accepted; existing clients re-authenticate automatically from their stored seed.
- Permissions use `roomId = session.identity.subject` (the backend `userId` is the identity subject), so only devices holding a valid session for that room can read/write that room's rows.
- `rooms` is read-only to clients; only the Worker's trusted backend can create it or update `deleteEpoch`.
- `messages` and `readReceipts` are insert-only for clients, and their insert policy requires `exists rooms(roomId = this.roomId, deleteEpoch = this.epoch)` — the server rejects stale or future epochs.
- Clients cannot delete rows directly; deletion goes through Worker endpoints so the Worker can call `eraseRows()` and remove R2 objects.
- API hardening implemented: same-origin `Origin` check on `/api/*` (missing `Origin` allowed for non-browser clients), JSON body limit 16 KiB, image limit 2 MiB with pre-read `Content-Length` check, UUID/token validation, and lightweight per-isolate in-memory rate limits for join/create (60/min), image upload (120/min), and delete (120/min). Per-isolate limits are a first-line throttle, not a global quota.
- Phase 0 negative tests to keep in CI: no cookie/bad cookie cannot sync or call API; wrong epoch inserts are denied; clients cannot update `rooms` or delete rows; non-room token cannot access another room's rows; image fetch without auth is 401.

---

## 3. Encryption and message format

- Use **AES-256-GCM via WebCrypto** (iOS Safari/PWA supports it in secure contexts). Choose one algorithm; do not keep "AES-GCM or XChaCha" as an option.
- Random 96-bit nonce per message and per image; never reuse a nonce under the same key. Text and images use separate derived keys.
- Message plaintext is a versioned JSON envelope: `{ v: 1, text, senderName }`. Enforce a max plaintext size (e.g., 32 KiB) before encryption.
- AAD binds: `v`, `roomId`, `messageId`, `epoch`, `senderId`, `timestamp`, and `type` (`text`/`image`). Tampering with row metadata causes decryption failure.
- Ciphertext envelope fields in the row: `ciphertext`, `nonce`; image rows also store deterministic `imageKey`, `imageNonce`, `imageWidth`, `imageHeight`.
- Sender ID and timestamp remain server-visible metadata; document this in the threat model. Any room member can send messages and can claim any `senderId`/`timestamp`; E2EE protects content from Cloudflare, not against a malicious seed holder. AAD prevents undetected server tampering with those fields.
- Decryption failures show a safe placeholder/retry state; do not crash the message list.
- Local secret policy: persist roomId + seed/derived key material locally (required for offline reopen) in a dedicated app storage namespace; document that browser storage is not protected against XSS or device compromise. Do not store secrets in service-worker caches.
- Scrub `#r`/`#k` from the URL after reading with `history.replaceState`; use a strict CSP and no third-party analytics/scripts that can read location/local storage.

---

## 4. Jazz 2 schema and permissions

```ts
export const schema = s.defineSchema({
  rooms: s
    .table({
      roomId: s.string(),
      createdAt: s.timestamp(),
      deleteEpoch: s.int(),
    })
    .history("latest"),

  messages: s
    .table({
      roomId: s.string(),
      epoch: s.int(),
      ciphertext: s.bytes(),
      nonce: s.bytes(),
      senderDeviceId: s.string(),
      timestamp: s.timestamp(),
      imageKey: s.string().optional(),
      imageNonce: s.bytes().optional(),
      imageWidth: s.int().optional(),
      imageHeight: s.int().optional(),
    })
    .history("latest")
    .indexOnly(["roomId"])
    .compositeIndex(["roomId", "epoch", "timestamp"]),

  readReceipts: s
    .table({
      roomId: s.string(),
      epoch: s.int(),
      messageId: s.uuid(),
      deviceId: s.string(),
      readAt: s.timestamp(),
    })
    .history("latest")
    .indexOnly(["roomId", "messageId"]),
});
```

Permissions (generated `jazz.permissions.json` verified):

```json
{
  "rooms": { "read": "roomId = session.identity.subject", "insert": "false", "update": "false", "delete": "false" },
  "messages": {
    "read": "roomId = session.identity.subject",
    "insert": {
      "allOf": [
        "roomId = session.identity.subject",
        "exists rooms(roomId = this.roomId, deleteEpoch = this.epoch)"
      ]
    },
    "update": "false",
    "delete": "false"
  },
  "readReceipts": {
    "read": "roomId = session.identity.subject",
    "insert": {
      "allOf": [
        "roomId = session.identity.subject",
        "exists rooms(roomId = this.roomId, deleteEpoch = this.epoch)"
      ]
    },
    "update": "false",
    "delete": "false"
  }
}
```

Implementation notes to validate in Phase 0:

- Indexes implemented: `messages(roomId)` + composite `(roomId, epoch, timestamp)`; `readReceipts(roomId)` + `messageId`.
- Messages are immutable after insert. No `status` column; no per-message `lastActivity` writes.
- `rooms` is latest-only and only updated on room creation or delete-all (`deleteEpoch`).
- `roomId` is `s.string()` (not `s.uuid()`) because permissions compare it with `session.identity.subject`, which the schema types as `string`. It still holds a UUID string.
- Client-generated message IDs use `db.upsert(app.messages, messageId, ...)`; `db.insert` returns a server-generated ID and is not used where the ID must be known before image upload.
- `readReceipts` are one row per `(messageId, deviceId)`. Low volume makes per-message receipts preferable to a read-cursor watermark: a watermark can falsely mark late-arriving older offline messages as read, and client clocks can skew. A receipt is inserted only when that device actually views the message.
- Read state for UI: message is read if there is a receipt from any `deviceId` other than the sender's device. Delivery state is derived from local sync state (`wait({ tier: "global" })` / pending queue) and message existence; do not persist `sent`/`delivered` transitions. Receipts are client-asserted; a modified client can claim a read. `senderDeviceId` and `readReceipts.deviceId` are local random device IDs, not Jazz identities.
- Message ordering: `orderBy(timestamp desc)` with `(timestamp, id)` cursor pagination (limit 50, load older on scroll). Document that timestamps are client-supplied; clock skew can reorder messages, but read receipts remain correct because they are per-message.
- Validate exact Jazz 2 syntax for relations, indexes, unique constraints, latest-only history, and `eraseRows()` in a small compile/test spike before building app code.
- Validate whether Jazz 2 exposes stable row IDs/message IDs for client-created rows. If not, adjust R2 keys/delete/push-free idempotency to use server-assigned IDs after insert.

---

## 5. Images

- One image per message (matches current UI/product). If multiple attachments are needed later, extend to an `images` list and adjust delete to list the message prefix.
- Client pipeline:
  1. Accept paste/drop/file picker; on iOS also support file input/share fallback because clipboard image paste is unreliable.
  2. Decode and resize/compress (max dimension e.g. 1600 px, target max ~1.5 MB). Handle EXIF orientation, strip metadata, and define policy for PNG transparency / animated GIF (convert to JPEG/WebP or preserve first frame; document behavior). Current always-JPEG compression must be replaced with format-aware handling.
  3. Encrypt bytes with `imageKey` + random `imageNonce`; AAD includes `v`, `roomId`, `messageId`, `epoch`, `type="image"`.
  4. Upload encrypted bytes to `PUT /api/rooms/:roomId/messages/:messageId/image` with `Authorization: Bearer <roomAuthToken>`; deterministic R2 key `rooms/{roomId}/{messageId}/image`.
  5. Insert the message row with `imageKey`, `imageNonce`, dimensions, `epoch`. If insert fails, client calls delete for that key. Upload endpoint rejects stale `deleteEpoch` uploads; a periodic/opportunistic orphan cleanup removes failed uploads.
- Serving:
  - `GET /api/rooms/:roomId/messages/:messageId/image` requires `Authorization` and room membership/auth; returns encrypted bytes.
  - Client fetches with `fetch` + `Authorization`, decrypts in memory, and creates an object URL. Do **not** use `<img src="/api/...">` (cannot send auth headers) and do not use cookies unless CSRF is designed.
  - Lazy-load/decrypt only visible images with `IntersectionObserver`; keep an LRU in-memory decrypted cache and revoke object URLs on unmount/delete. Do not store plaintext images in Cache API/SW cache.
  - Full-size viewer on click; delete message/delete-all purges local image cache and object URLs.
- R2 deletion:
  - Single message: delete exact key `rooms/{roomId}/{messageId}/image` (idempotent).
  - Delete-all: list objects under `rooms/{roomId}/` with pagination and delete in batches; there is no delete-by-prefix API.
  - Handle upload/delete races via epoch check and orphan cleanup. Disable R2 object versioning (or delete all versions) so deleted images are not retained in R2 versions.

---

## 6. Deletion and space reclamation

### Delete one message

1. Client hides the message locally and sends:
   ```http
   DELETE /api/rooms/:roomId/messages/:messageId
   Authorization: Bearer <roomAuthToken>
   ```
   Offline: queue in durable outbox and retry.
2. Worker verifies auth hash/membership, erases the message row and its `readReceipts` via trusted `jazz.eraseRows(...)`, deletes the deterministic R2 key, and returns 204.
3. Jazz sync propagates the erased row to connected clients; offline clients drop it on reconnect.
4. Client clears local row/image cache/object URLs.

### Delete all messages (keep room/seed/invite link)

1. Client sends `DELETE /api/rooms/:roomId/messages` with auth. Offline: queue.
2. Worker verifies auth, increments `rooms.deleteEpoch` (latest-only update), then processes in resumable batches:
   - list message IDs for the room with `epoch < currentEpoch`;
   - `eraseRows()` messages and related `readReceipts` in batches (handle Jazz `503`/busy retries with backoff);
   - list/delete R2 objects under `rooms/{roomId}/` in batches;
   - return progress/`hasMore`; client continues calling until complete (or Worker resumes from D1 job/cursor). Do not depend on Cloudflare Queues/Workflows; keep it free-tier compatible.
3. Client clears local Jazz room data, service-worker caches, and image caches, then keeps the same room/seed active. Jazz 2 exposes `db.deleteClientStorage()` for the active account namespace; it keeps the backend session/account and reopens a clean local replica, so the same room/seed/cookie remain usable and no new device account is needed. Seed/room metadata lives outside Jazz storage in `localStorage` (`solo-room-v1`).
4. Offline clients: on reconnect they receive the new `deleteEpoch`; any local messages with `epoch < currentEpoch` and any pending old-epoch inserts are dropped. This prevents offline message resurrection.
5. Concurrent inserts: messages inserted after the epoch bump use the new epoch and survive; messages from stale clients with an old epoch are rejected/erased. This defines delete-all semantics clearly.

### Space reclamation guarantees

- Images live in R2 and are deleted explicitly; R2 storage is freed.
- `.history("latest")` on all tables prevents row-version growth.
- `eraseRows()` removes current + historical content, leaving a contentless tombstone. Measure `ctx.storage.sql.databaseSize` and Cloudflare storage metrics in Phase 0 before/after delete-all.
- SQLite may reuse freed pages without shrinking the file; verify whether any supported compaction path exists. If not, document that logical rows are removed and pages are reused; do not promise physical DO file shrinkage unless Phase 0 proves it.
- Cloudflare SQLite DOs support point-in-time recovery up to 30 days; deleted data may remain recoverable in PITR/backups for that window. Do not claim immediate cryptographic erasure. State this retention caveat in the product/docs.
- Local storage: IndexedDB/browser storage may not shrink after row deletion. Delete-all must clear the room's local DB/cache or reset the client store as described above; verify on iOS that storage usage actually drops.
- Acceptance criteria:
  - Message disappears for connected users immediately; offline users lose it on next sync.
  - Jazz queries/history return no message content.
  - R2 object is gone.
  - Local IndexedDB/cache/object URLs no longer contain plaintext or ciphertext for deleted items.
  - Delete-all leaves the room usable for new messages with a new epoch.
  - Phase 0 records measured DO storage behavior and local storage behavior.

---

## 7. PWA, service worker, and iOS

### Remove all notification code

Delete/do not port:

- `worker/src/push.ts`, `/trigger-push`, `/vapid-public-key`, VAPID secrets, push subscription schema/rows;
- service-worker `push` and `notificationclick` handlers;
- `PushPrompt`, `NotificationBadge`, notification settings, `use-unread-messages` notification logic, `use-tab-visibility` tab blinking, `tab-blink.ts`, `background-sync.ts`, `push.ts`;
- any notification permission prompts/badges.

Read receipts and delivery state in the chat UI stay.

### Serwist configuration

- `/jazz` and `/api` → `NetworkOnly`.
- Cache app shell, Next.js hashed static chunks, Jazz WASM/shared-worker chunks for offline startup. Because static export has no automatic Serwist manifest, generate a build-time precache manifest listing hashed chunks/WASM; otherwise offline startup fails after first install.
- Navigation fallback must serve `/chat` (not `/offline`) for `/chat` and invite URLs; serve `/offline` only as final fallback.
- Cache versioning and cleanup of old caches on activate. Avoid `skipWaiting` breaking old tabs: either keep old hashed chunks available until reload or show a "reload to update" prompt. Add a forced update/reload path for breaking backend/protocol changes.
- Service worker must not cache `/api/*` image responses or `/jazz` responses.
- Same-domain full replacement: new SW activate deletes old Classic app caches; app bootstrap clears old Classic localStorage keys (e.g. `solo-chat-auth-storage`, old room keys) and old Classic IndexedDB databases once. Do not delete new-format data.
- Old `?room=` links redirect to `/` (no alias migration).

### iOS PWA constraints

- Parse `#v`/`#r`/`#k` on initial load and `hashchange`, before any redirect; never lose the fragment during hydration; scrub it after reading.
- Safari and installed standalone PWA have separate storage. External links generally open Safari, not the installed PWA. Provide:
  - Safari flow: open chat or "Add to Home Screen"; copy invite link/seed.
  - Installed PWA flow: paste invite URL or enter 12-word seed.
- Detect standalone (`navigator.standalone === true` / `display-mode: standalone`); keep manifest `id`, `start_url`, `scope` stable.
- Test Add to Home Screen from invite URL, cold start from Messages/WhatsApp/Safari, already-running PWA, paste-link/seed, and offline startup.
- Verify Jazz 2 WASM/local-first client works in iOS standalone PWA: SharedWorker support and fallback if unavailable, IndexedDB/OPFS persistence, storage eviction risk (`navigator.storage.persist()`), memory pressure, WASM MIME headers, and multi-tab behavior. If SharedWorker is unsupported/buggy on iOS, implement a single-runtime fallback (e.g. dedicated worker/tab lock) before committing.
- Image paste on iOS may not deliver image clipboard data; test and provide file picker fallback.
- Keep safe-area/keyboard/scroll behavior smooth; test real iOS devices, not only simulators.

---

## 8. Phased implementation

### Phase 0 — Spike and validate (hard gate)

**Implementation status (current branch):** the vertical slice is working locally with `jazz-tools@2.0.0-beta.11` on the Free-plan-compatible Worker setup:

- Static Next export served from the same Worker as `/jazz` and `/api`; D1 migration + R2 binding + `JazzCore`/`JazzBackend` run under `wrangler dev`.
- Create room → 12-word seed → invite URL/seed join → local-first sync → text send/decrypt → per-message read receipts → delete one → delete-all epoch bump → post-delete send all pass in headless Chromium with two independent browser contexts.
- Encrypted image flow works end-to-end: file picker + clipboard paste, client-side JPEG compression/resize, AES-GCM image encryption with image-key AAD, R2 upload/fetch, thumbnail render, full-size viewer, single delete, delete-all R2 purge, and send after delete-all. Delete-all clears the local Jazz store and reloads onto a fresh store.
- Local-first WASM + broker worker load and offline reload/send work. A postbuild script copies hashed Jazz WASM/worker assets to the unhashed names the broker worker requests.
- Permission negative tests pass: stale epoch and wrong epoch inserts are denied by the server (`authorization_denied`).
- Auth hardening implemented and verified: random opaque `solo_session` cookie (no roomId/token embedded), cross-origin API requests rejected with 403, logout revokes the session server-side (old cookie gets 401), 16 KiB JSON limit, 2 MiB image limit, and in-memory rate limits.
- Offline delete-one, offline delete-all, durable outbox across reload, reconnect flush, second-device propagation, and "New chat" room replacement with fresh seed verified end-to-end in headless Chromium.
- Staging deployed to Cloudflare (`solo-staging`, `https://solo-staging.marcio-mat.workers.dev`) with real D1 (`solo-staging-db`), R2 (`solo-media-staging`), and Durable Objects. Remote migrations applied. Worker bundle is 61.5 MiB uncompressed, under Cloudflare's current 64 MiB limit on all plans. Staging e2e suite passes: health, cross-origin rejection, room creation with opaque session cookie, seed join, two-way sync, encrypted image upload/decrypt, full-size viewer, right-click delete, delete-all epoch + post-delete send, invite link auto-join, logout revocation; R2 is empty after delete-all.
- PWA/cutover hardening implemented: `scripts/build-sw.mjs` generates a content-hashed precache manifest from `out/` (110 files, 14.6 MiB; browser plain WASM + broker worker + app shell; full WASM is runtime-cached on demand). `scripts/postbuild-assets.mjs` now renames hashed Jazz WASM/broker assets to canonical unhashed names and rewrites references instead of shipping duplicate copies (out reduced from 63 MiB to 33 MiB). New SW cache names (`solo-v2-*`) avoid old Classic cache collisions; legacy cache names are deleted on activate. `src/lib/room/cleanup.ts` performs one-time removal of Classic localStorage keys (`solo-chat-*`, `solo-username`, notification keys), Classic IndexedDB databases (`jazz-storage`, `cojson`), and legacy caches while preserving new-format data; covered by `tests/e2e/legacy-cleanup.mjs` on local and staging.
- Test suite and CI added: Node unit tests (`tests/unit/*.test.mjs`) cover fixed BIP-39/HKDF vectors, AES-GCM text/image round-trip + AAD/ciphertext tampering, invite-link parsing, and offline outbox queue/flush behavior. Playwright e2e tests (`tests/e2e/{smoke,actions,images,hardening-offline,signout,legacy-cleanup}.mjs`) run through `npm run test:e2e:local` (starts a local Worker on port 8790) and pass against both local and staging. API negative tests cover cross-origin, unauthenticated, wrong-room, and stale-epoch image uploads. GitHub Actions workflow `.github/workflows/ci.yml` runs `generate --check`, typecheck, build, unit tests, and local e2e.
- DO storage measurement (isolated local persist dir, 60 messages of ~3 KiB): JazzCore grew to ~2.95 MiB in WAL before delete-all and ~3.26 MiB after delete-all; after checkpoint the SQLite file was ~600 KiB. Inspecting the DB after delete-all showed `messages` retains 60 tombstone rows with all content columns NULL (`_state = 11`), `messages__h` is empty, and the room's `deleteEpoch` incremented to 1. `eraseRows` therefore erases content/logical rows and the Worker deletes R2 image objects, but SQLite does not physically compact or shrink automatically; tombstones/free pages remain and can be reused by future writes. At expected volume (1–2 messages/month) this is acceptable; document that delete-all is logical erasure plus client store reset, not guaranteed physical disk compaction, and that DO PITR/history retention caveats still apply. Staging GraphQL DO storage rollups had not yet emitted rows at the time of checking; confirm once the hourly rollup is available.
- PWA metadata hardening: manifest now declares stable `id: "/"` and `scope: "/"`; startup requests `navigator.storage.persist()` where supported to reduce eviction risk on mobile.
- Production cutover executed: production D1 `solo-db` (`41c5f900-e2f2-4c65-9141-896619baa5bd`) and R2 `solo-media` created and migrations applied; top-level Worker `solo-push` (internal name retained to keep Durable Object namespaces and existing wiring) now serves the canonical production origin **`https://solo-chat.mmdev.uk`**. `solo-push.mmdev.uk` custom domain and DNS record were removed (the Worker script keeps its legacy internal name `solo-push` for Durable Object namespace continuity). Old Classic Pages project `solo-chat` remains live and untouched at `https://solo-chat.pages.dev` for now. Full e2e suite passed against `https://solo-chat.mmdev.uk` (health, auth, sync, images, actions, offline/outbox, new chat, logout, legacy cleanup, `?room=` redirect), and the smoke test passed again after removing the old domain. New-chat local reset clears Jazz `jazz-*` localStorage keys so the new room account signs in cleanly. Header now includes a Sign out action that revokes the session and clears local chat data (saved seed, outbox, Jazz localStorage/IndexedDB) while explicitly confirming that room data on the server remains available to other devices; covered by `tests/e2e/signout.mjs`. iOS PWA headers use `safe-top` (`env(safe-area-inset-top)`) so the top controls stay clear of the status bar/selfie camera area. Old VAPID secrets and legacy `ROOM_ALIASES` KV namespace removed; old `solo-relay.mmdev.uk` tunnel left in place for the short transition window. Production test rooms/sessions and R2 test objects were purged after the smoke run.
- Remaining Phase 0 items before calling it complete: real iOS device/PWA test (Add to Home Screen, standalone cold start, HEIC/photo-library picker, clipboard image copy, long-press menu, safe areas) and confirming staging DO storage rollup after the hourly metric appears. Remaining cutover follow-up: retire old `solo-relay.mmdev.uk` tunnel and decide when to retire `solo-chat.pages.dev` after the transition window; monitor production errors.

Original Phase 0 checklist:

- Static export connects via `/jazz`; local-first WASM works on desktop and iOS PWA; offline startup works with precached chunks/WASM.
- Invite URL `#v=1&r=&k=` and 12-word seed entry resolve the same room/key; fragment parsing/scrubbing works.
- D1 create/join is idempotent under duplicate requests; D1 primary reads are consistent.
- Jazz 2 permission negative tests pass; clients cannot cross rooms, insert wrong epochs, update `rooms`, or delete rows.
- `eraseRows()` removes row + history and propagates deletion to a second online client and an offline client on reconnect.
- Delete-all epoch flow works, including concurrent offline insert/stale-epoch rejection.
- Measure DO `databaseSize`/storage before and after delete-all; record whether compaction exists; document PITR caveat.
- R2 encrypted upload/fetch/delete works with auth header + fetch/decrypt; orphan/race handling works; R2 versioning disabled.
- Image upload/decrypt/lazy-load/full-size viewer works on iOS; image paste fallback works.
- Client storage reset/per-room purge works and frees local space; old Classic storage cleanup works on same origin.
- Single-room create/join/delete UI flow works with no notification code present.
- Smoke-check Worker deployment/bundle/CPU on Free plan (platform check, not a usage/capacity concern).
- Old cached PWA/service-worker replacement and old relay transition behavior are tested.

### Phase 1 — Backend, schema, crypto, API

- Add Jazz 2 schema, relations/indexes/constraints, permissions, generated artifacts/migrations.
- Implement Worker routes:
  - `/jazz/*` via `jazzWorker`
  - `POST /api/rooms` (idempotent create, unique seedLookup, store authHash)
  - `POST /api/rooms/join` (seed lookup join)
  - `POST /api/rooms/:id/join` (invite URL join)
  - `PUT /api/rooms/:id/messages/:messageId/image`
  - `GET /api/rooms/:id/messages/:messageId/image`
  - `DELETE /api/rooms/:id/messages/:messageId`
  - `DELETE /api/rooms/:id/messages` (chunked/resumable delete-all with epoch)
- Implement seed derivation, AES-GCM encrypt/decrypt, AAD, test vectors, D1 auth verification, trusted Jazz membership/deletion.
- Implement R2 key layout, auth, deletion, epoch/orphan handling.
- Remove old push/alias code from the new Worker; keep old worker/relay only for transition if needed.
- Add basic validation/rate limits/max sizes; same-origin CORS; no secret logging.

### Phase 2 — Client migration

- Replace Classic Jazz provider with Jazz 2 provider (`serverUrl: "/jazz"`, local-first client, backend cookie auth; no device accounts).
- Replace schema/hooks/components:
  - `useCoState`/`co.map`/`Group` → Jazz 2 `useAll`/queries/`Db` writes.
  - Single-room create/join UI with seed display, seed input, invite URL parse/copy, save-seed confirmation.
  - Message list with pagination (`limit` 50, load older on scroll), optimistic send, `wait({ tier: "global" })` delivery state, no status writes.
  - Per-message read receipts on visibility/read; derive read state from receipts from other devices.
  - Image paste/file picker → resize/compress/encrypt/upload → insert row; lazy decrypt display; full-size viewer; delete cleanup.
  - Delete one / delete all via Worker; durable offline delete outbox; delete-all epoch handling and local purge.
- Remove Classic Jazz packages/imports (`jazz-tools/media` `createImage`, Classic `Group`, etc.).
- Remove all notification/push code and UI; keep read/delivery indicators.
- Clear old Classic local data/caches on first new-app load; old `?room=` links redirect to `/`.

### Phase 3 — PWA, service worker, iOS

- Update Serwist config and build-time precache manifest as above; remove push handlers; add cache cleanup/update prompt.
- Implement invite-link handling, fragment scrub, Safari/standalone handoff, paste-link/seed fallback, iOS install/standalone detection.
- Implement storage persistence request and local purge/measurement; verify iOS WASM/SharedWorker/fallback.
- Test iOS link entry from Safari, Messages, WhatsApp, Notes, clipboard into Safari and installed PWA; cold start and already-running PWA; image paste/file fallback.
- Test desktop Chrome/Safari/Firefox and Android PWA for local-first/offline/image/delete behavior.
- No push notification tests (feature removed).

### Phase 4 — Cutover (clean start, same domain)

- Deploy staging Worker/DO/R2/D1; run full checklist.
- Deploy new static export and Worker on the existing production origin as a full replacement.
- Old local data is abandoned and cleaned; no data migration.
- Keep old relay/old push worker available only as long as needed for cached old clients to update, or accept breakage per product decision; monitor and then retire Oracle VM/old worker.
- Verify old installed PWAs receive the new service worker and clean old caches; verify old `?room=` links redirect to new home.
- Remove old DNS/routes/secrets after retirement.

### Phase 5 — Operations

- Pin `jazz-tools`/Jazz 2 version; commit lockfile + generated artifacts.
- Staging Worker/DO/R2/D1 for upgrades; test wire/schema compatibility before production.
- Add export/backup script (rooms/messages/images; encrypted or clearly documented plaintext handling) and a tested restore drill. A DO restore must account for clients with stale local state; define an epoch/client-purge rule so restored older data cannot be resurrected.
- Add protocol/schema version handshake and "reload required" path for incompatible cached clients.
- Minimal observability: privacy-safe error logs/metrics for Worker/DO/R2/D1 failures, delete job failures, and auth failures. No secrets/plaintext. Cloudflare free-tier alerts are optional at expected volume.
- Document runbooks: deploy/rollback, DO PITR restore, D1 restore, R2 lifecycle/versioning, lost seed (no recovery), delete-all retention caveat.

---

## 9. Free-tier and minimal-usage notes

- Expected volume: ~1–2 messages/month. Cloudflare daily request/row-write/DO-duration limits are effectively irrelevant; do not design capacity budgets, per-message cost spreadsheets, presence throttles, or paid-tier fallbacks.
- Still keep simple safety rails:
  - max message plaintext size (e.g., 32 KiB) and ciphertext row size;
  - max image dimensions/bytes;
  - basic rate limits on create/join/upload/delete;
  - batched/resumable delete-all and R2 list/delete;
  - no per-message `rooms.lastActivity` writes; `.history("latest")` everywhere.
- The only free-tier check needed in Phase 0 is a deployment/smoke test that the Jazz 2 Worker fits and serves sync/API on the Free plan. Worker script size and per-request CPU are platform constraints independent of usage volume.
- R2 free tier requires a payment method on file (Cloudflare account prerequisite); usage remains within free allotment.

---

## 10. Main risks

| Risk | Mitigation |
|---|---|
| Jazz 2 Cloudflare integration is experimental | Pin version, staging core, Phase 0 spike, keep app-level crypto/API independent; fallback to Yjs/Automerge + per-room DO if Phase 0 fails |
| Worker script/CPU does not fit Free plan | Phase 0 smoke test; if it fails, it is a hard platform constraint requiring architecture/plan change (not a usage issue) |
| DO physical compaction may not shrink file | Phase 0 measurement; latest-only tables + R2; document page reuse and PITR 30-day retention; do not promise physical shrink unless proven |
| Delete-all/offline concurrency resurrects messages | Room `deleteEpoch`; clients drop stale-epoch rows; Worker rejects/erases old-epoch inserts; test insert-vs-delete concurrency |
| Local storage does not shrink / `deleteClientStorage` too broad | Prefer per-room purge; if whole-client reset is required, preserve seed/room metadata separately and rejoin online; measure on iOS |
| Auth/permission bypass or cross-room access | Backend cookie maps to `userId = roomId`; permissions compare `roomId = session.identity.subject`; epoch enforced by `exists rooms(...)`; Phase 0 negative tests pass; keep them in CI |
| Seed/URL/key leakage | No secrets in logs/query/path/push; scrub fragment; CSP; no third-party analytics; document URL is a bearer capability |
| Read receipts wrong with clock skew/offline messages | Per-message receipts instead of watermark cursors; derive delivery from sync state |
| Image upload/delete races and orphans | Deterministic R2 keys; epoch check on upload; delete exact key/prefix; orphan cleanup; disable R2 versioning |
| iOS PWA storage/WASM/SharedWorker issues | Phase 0 real-device test; fallback runtime if SharedWorker unsupported; storage persist/purge; precache WASM/chunks; image paste fallback |
| Same-domain cutover strands old cached PWAs | New SW cache cleanup/update path; keep old relay briefly for transition; old `?room=` redirect; test update on installed PWA |
| PITR/backups retain deleted data | Document 30-day PITR caveat; disable R2 versioning; do not claim cryptographic erasure; define backup retention |
| Lost seed/device | No recovery by design; onboarding requires confirming seed saved; new chat/new seed flow |

---

## 11. Revised go/no-go criteria

Do not start full implementation until Phase 0 proves:

1. Jazz 2 Worker deploys and serves local-first sync/API on the Free plan; static export connects via `/jazz`; iOS PWA WASM/local-first startup/offline works (or fallback runtime is designed).
2. `eraseRows()` removes row + history and propagates deletion to online and offline clients on reconnect; DO storage behavior is measured and accepted with documented page-reuse/PITR caveats.
3. Delete-all epoch flow handles concurrent/stale offline inserts without resurrection; local storage purge actually frees space.
4. Jazz 2 permissions enforce room isolation; clients cannot read/write another room, insert stale/future epochs, update `rooms`, delete rows, fetch images without auth, or call delete without auth.
5. Seed derivation + AES-GCM/AAD + D1 lookup/auth works with test vectors; no seed/encryption key/plaintext leaks to Worker/R2/logs; invite URL and 12-word seed produce identical keys.
6. R2 encrypted upload/fetch/delete with auth-header fetch+decrypt works; image race/orphan cleanup works; R2 versioning disabled.
7. Same-domain clean-start cutover works: old Classic local data/caches are cleaned, old `?room=` links redirect, new SW updates installed PWA, and old relay retirement path is defined.

If items 1–4 fail, stop and reconsider the architecture rather than forcing Jazz 2’s single-core Cloudflare integration to satisfy requirements it cannot support.
