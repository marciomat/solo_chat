# Migration Plan: Jazz Classic (Oracle) → Jazz 2 on Cloudflare Free Tier

**Status: complete — v2 implemented, deployed, and verified on a real iPhone PWA (2026-12-31).**

This document is the final plan and implementation record for the shipped app at **`https://solo-chat.mmdev.uk`**. It has been reconciled with the actual code and deployment. Superseded ideas (push notifications, data migration, multi-room UI, paid-tier planning, staging/transition infrastructure) are removed or explicitly marked as retired.

---

## 0. Locked decisions and final status

1. **Blob storage: R2.** Images are encrypted client-side and stored in R2 under deterministic keys (`media/rooms/{roomId}/{messageId}`). R2 is within Cloudflare's free tier (10 GB storage). A payment method is required to enable R2; expected usage is far below free limits. The SQLite-blob fallback is not used.
2. **No notifications at all.** Web Push, VAPID keys, push subscriptions, service-worker `push`/`notificationclick` handlers, notification permission UI, app badges, desktop tab blinking, periodic background sync, and notification settings are removed. Read receipts and delivery indicators remain message state in the chat UI.
3. **Single active room per device.** There is no room list or picker. Creating a new chat generates a new 12-word seed and replaces the active local room; the old server room remains accessible only with its saved seed/invite URL. New chat is blocked while deletions are queued for the current room.
4. **Delete-all keeps the room.** "Delete all messages" clears messages, read receipts, and images, increments the room `deleteEpoch`, and leaves the room, seed, and invite link usable for future messages. Any seed holder may delete.
5. **Clean start, same origin, full replacement.** No Classic → Jazz 2 data migration. The new app fully replaced the old app on the production origin. Old local data/caches/service workers are cleaned up by the new app; old `?room=` links redirect to the new home screen. The old Classic Pages project (`solo-chat.pages.dev`) was deleted; `solo-push.mmdev.uk` was removed; the old relay and `oracle-vm` tunnel were retired; the staging environment was torn down.
6. **Cloudflare Free tier only.** Expected usage is roughly 1–2 messages per month, so daily request/row/duration caps are not a capacity concern. Access limits were checked against production analytics and remain far below thresholds (see §9). Worker bundle size and CPU are platform constraints independent of message volume.
7. **Seed E2EE is app-layer.** Jazz 2's membership-key E2EE does not map cleanly to "the 12-word seed is the room key." Room auth, lookup, and encryption keys are derived from the seed client-side; the Worker never receives the seed or encryption key.
8. **Invite URL + seed entry are equivalent.**
   - Invite URL: `https://solo-chat.mmdev.uk/chat#v=1&r=<roomId>&k=<base64url(seedEntropy)>`
   - Seed entry: user types the 12 words; Worker resolves `seedLookup → roomId` via D1.
   - `#k` is the 16-byte BIP-39 entropy. It is functionally equivalent to the 12-word seed (the words can be reconstructed from it); it is not lower-risk.
   - No key material in query strings, paths, logs, or analytics. The invite fragment is scrubbed after reading.
9. **iOS PWA is a first-class path.** Real-iPhone PWA verification completed: core chat flows, safe areas, offline behavior, images, long-press actions, delete confirmation, sign-out/rejoin, and PWA behavior worked well. Long-press is touch-only; desktop uses right-click context menu.
10. **Worker bundle is kept well below the limit.** Jazz 2's unused Inspector UI assets are stubbed out at install/build time, reducing the Worker from ~61.5 MiB to ~20.0 MiB uncompressed (~7.8 MiB gzip). See §1.

---

## 1. Final architecture

```text
PWA (Next.js static export, same origin https://solo-chat.mmdev.uk)
  ├─ Jazz 2 local-first client (IndexedDB + WASM shared worker)
  ├─ Seed-derived encryption/auth
  ├─ No notifications/push code
  └─ Serwist service worker (app shell + WASM/chunk cache; /api and /jazz NetworkOnly)
          │ HTTPS + WebSocket  /jazz
          │ HTTPS              /api/*
          ▼
Cloudflare Worker "solo-push" (Free plan, same origin; legacy internal name kept
for Durable Object namespace continuity)
  ├─ Jazz 2 backend: jazzWorker
  │    ├─ JazzCore    Durable Object (SQLite)  ← rows, metadata, sync
  │    └─ JazzBackend Durable Object (SQLite)  ← HTTP stream fallback
  ├─ /api/health
  ├─ POST /api/rooms, /api/rooms/join, /api/rooms/:id/join
  ├─ POST /api/session/logout
  ├─ PUT/GET/DELETE /api/rooms/:id/messages/:messageId/image
  ├─ DELETE /api/rooms/:id/messages/:messageId
  ├─ DELETE /api/rooms/:id/messages              (delete-all + epoch bump)
  └─ scheduled() daily cron 03:23 UTC
       ├─ DELETE expired D1 sessions
       └─ sweep orphaned R2 images older than 24 h
          │
          ├─ R2 bucket "solo-media"  ← encrypted images only
          └─ D1 database "solo-db"    ← rooms + sessions
```

### Deployment configuration (shipped)

- Static export served by Cloudflare Workers Assets from `./out` on the same origin.
- `wrangler.jsonc`:
  - `compatibility_date: "2026-04-01"`, `compatibility_flags: ["nodejs_compat"]`
  - `new_sqlite_classes: ["JazzCore", "JazzBackend"]`
  - `durableObjects({ binding: env.JAZZ, lifecycle: "hibernate" })`
  - R2 binding `JAZZ_BLOBS` → `solo-media`
  - D1 binding `DB` → `solo-db` with `migrations_dir: "migrations"`
  - custom domain `solo-chat.mmdev.uk`
  - cron trigger `23 3 * * *`
- Jazz client uses `serverUrl: "/jazz"` and `jazz-tools/local-first`.
- Worker script internal name remains `solo-push` to preserve existing Durable Object namespaces/data; it is not a public URL.
- Old Classic Worker routes, VAPID secrets, `ROOM_ALIASES` KV, relay DNS/tunnel, old Pages project, and staging config are removed.

### Worker bundle and Inspector stub

Jazz 2 ships an embedded Inspector UI asset map containing base64 copies of both Jazz WASM builds (~41.5 MiB of JS). Cloudflare Workers bundle all dynamic imports into one script, so it was uploaded even though the app never uses the Inspector.

- `scripts/stub-jazz-inspector.mjs` replaces only `node_modules/jazz-tools/dist/backend/inspector-ui-files.js` with an empty asset map after verifying `jazz-tools@2.0.0-beta.11` and the expected file layout.
- `postinstall` applies the stub automatically after `npm ci`; CI runs `node scripts/stub-jazz-inspector.mjs --check`.
- `--restore` restores the backed-up original file locally; `npm ci` also restores the package before reapplying the stub.
- The Inspector API code is untouched. `/jazz/inspect/` returns the upstream "This jazz-tools build has no Inspector UI" 404; `/jazz/inspect/api` remains unauthorized without an `inspect` hook (verified 401 in production).
- Measured result: **20,456 KiB uncompressed / 8,021 KiB gzip**, Worker startup ~23 ms. Remaining size is mostly the two Jazz WASM engines (~18 MiB). Upstream Jazz beta upgrades intentionally fail the stub script until reviewed.

---

## 2. Room model, auth, and join flow

### Single-room lifecycle

- On first launch, show create/join screen.
- **Create:** generate a new 12-word BIP-39 seed, derive values, call Worker `POST /api/rooms`, store roomId/seed locally, show seed once with an "I saved my seed" confirmation, then open the chat.
- **Join by invite URL:** parse `#v=1&r=<roomId>&k=<entropy>`, derive keys, call `POST /api/rooms/:roomId/join`, persist roomId/seed locally, scrub the fragment from the address bar.
- **Join by seed:** normalize/validate 12 words, derive `seedLookup` + `roomAuthToken`, call `POST /api/rooms/join` with `seedLookup`; Worker resolves `roomId`, verifies auth, sets an HttpOnly session cookie, returns `roomId`; persist locally.
- Creating/joining a room requires network access (D1 lookup + cookie session). Once joined, sending messages, read receipts, and image upload/decryption are local-first and sync automatically when online.
- **New chat while in a room:** confirm that the current room will be replaced locally and that the old room is only recoverable with its saved seed/invite URL. Create the new room, clear the old local Jazz store (`jazz-*` localStorage + client storage), persist the new room/seed, mark the new seed pending, and reload. The old server room is not automatically deleted; use delete-all before leaving if the user wants its content removed. New chat is blocked while deletions are queued for the current room.
- **Sign out (local wipe only):** revokes the server session, clears `solo-room-v1`, `solo-outbox-v1`, `solo-new-seed-v1`, `jazz-*` localStorage, all IndexedDB databases, and the session cookie. Keeps the install-level `solo-device-id` and app preferences. The UI explicitly states that server room data survives and other devices retain access.
- **Offline outbox:** single-message delete, delete-all, and failed image-upload cleanup use a durable `localStorage` outbox (`solo-outbox-v1`) with idempotent ops and automatic retry on `online` events / a 5-second interval. Local UI hides deleted items immediately and persists hidden state across reloads. Delete-one completes when the server returns success/404 and the row disappears from sync; delete-all hides all messages, disables sending until it completes, then resets local Jazz storage and reloads. Create/join are not queued offline.

### Key derivation (client-side only)

From the BIP-39 12-word mnemonic:

1. Normalize with NFKD, trim/collapse whitespace, lowercase English words; validate checksum with `@scure/bip39`.
2. Convert to 16-byte entropy with `mnemonicToEntropy`.
3. Derive domain-separated values with HKDF-SHA-256:

| Derived value | Purpose | Sent to server? |
|---|---|---|
| `seedLookup = HKDF(entropy, info="solo/v1/seed-lookup")` | Resolve seed → roomId in D1 | Yes, as an opaque lookup key |
| `roomAuthToken = HKDF(entropy, info="solo/v1/room-auth")` | Authorize create/join API calls | Yes, in the create/join JSON body over TLS; server stores only `SHA-256(roomAuthToken)` |
| `encryptionKey = HKDF(entropy, info="solo/v1/encryption-key", salt=roomId)` | Encrypt/decrypt message text | **Never** |
| `imageKey = HKDF(encryptionKey, info="solo/v1/image-key")` | Encrypt/decrypt image bytes | **Never** |

- Fixed test vectors for seed `abandon … about` and roomId `11111111-1111-4111-8111-111111111111` are covered in `tests/unit/crypto.test.mjs`.
- `roomId` is a server-created UUID stored in D1 alongside `seedLookup` (unique) and `authHash`.
- D1 stores only:
  - `rooms(room_id PK, seed_lookup UNIQUE, auth_hash, created_at)` — migration `0001_init.sql`
  - `sessions(session_hash PK, room_id, created_at, expires_at)` with indexes on `room_id` and `expires_at` — migration `0002_sessions.sql`
  - No aliases, no push subscriptions, no per-message rows.
- Worker logs must never contain seeds, entropy, `k`, auth tokens, or plaintext.

### Auth and room account

- **No device accounts and no `roomMembers` table.** A room is one Jazz backend-auth user whose `userId` is the `roomId`; every device with the seed authenticates as that same room account.
- Client calls Worker create/join with the seed-derived `roomAuthToken` in the JSON body. Worker verifies the token hash in D1, calls `jazz.createAccountFor(roomId)` as needed, creates a random 256-bit opaque session ID stored as `SHA-256(sessionId)` in `sessions` with a 180-day expiry, and sets an HttpOnly `SameSite=Strict` cookie `solo_session=<sessionId>`. The seed-derived token is never placed in a cookie.
- `authenticate(request)` verifies the session cookie (or `Authorization: Bearer <sessionId>` for non-browser/test clients) against `sessions` and returns `{ userId: roomId, expiresAt }`. Expired sessions are rejected and deleted. The client refreshes Jazz after create/join so `/jazz` sync uses that session cookie.
- `POST /api/session/logout` deletes the current session hash and clears both `solo_session` and the legacy `solo_room` cookie. Legacy `solo_room` cookies are no longer accepted.
- Permissions use `roomId = session.identity.subject` (the backend `userId` is the identity subject), so only devices holding a valid session for that room can read/write that room's rows.
- `rooms` is read-only to clients; only the Worker's trusted backend can create it or update `deleteEpoch`.
- `messages` and `readReceipts` are insert-only for clients, and their insert policy requires `exists rooms(roomId = this.roomId, deleteEpoch = this.epoch)` — the server rejects stale or future epochs.
- Clients cannot delete rows directly; deletion goes through Worker endpoints so the Worker can call `eraseRows()` and remove R2 objects.
- API hardening: same-origin `Origin` check on `/api/*` (missing `Origin` allowed for non-browser clients), JSON body limit 16 KiB, image limit 2 MiB with pre-read `Content-Length` check, UUID/token validation, and per-isolate in-memory rate limits for join/create (60/min), image upload (120/min), and delete (120/min). Rate-limit buckets are capped at 5,000 entries (expired entries evicted first, then oldest) to avoid unbounded isolate memory. Per-isolate limits are a first-line throttle, not a global quota.
- Negative tests in CI cover: no/bad cookie, cross-origin requests, wrong-room access, stale-epoch image upload, revoked sessions, and unauthenticated image/delete requests.

---

## 3. Encryption and message format

- **AES-256-GCM via WebCrypto** (supported on iOS Safari/PWA in secure contexts).
- Random 96-bit nonce per message and per image; never reused under the same key. Text and images use separate derived keys.
- Message plaintext is a versioned JSON envelope: `{ v: 1, text }`.
- AAD is the string:
  `solo/v1|<type>|<roomId>|<messageId>|<epoch>|<senderDeviceId>|<timestamp ISO>`
  where `<type>` is `text` or `image`. Tampering with row metadata causes decryption failure.
- Ciphertext envelope fields in the row: `ciphertext`, `nonce`; image rows also store `imageKey`, `imageNonce`, `imageWidth`, `imageHeight`, and `epoch`.
- Sender device ID and timestamp remain server-visible metadata. Any room member can send messages and can claim any `senderDeviceId`/`timestamp`; E2EE protects content from Cloudflare, not against a malicious seed holder. AAD prevents undetected server tampering with those fields.
- Decryption failures show a safe placeholder/retry state; the message list does not crash.
- Local secret policy: persist roomId + seed locally (required for offline reopen) in a dedicated app storage namespace (`solo-room-v1`); browser storage is not protected against XSS or device compromise. Secrets are not stored in service-worker caches.
- Scrub `#r`/`#k` from the URL after reading with `history.replaceState`; no third-party analytics/scripts are included.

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

Permissions (generated `jazz.permissions.json` verified by `npm run generate:check`):

```json
{
  "tables": {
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
}
```

Implementation notes:

- Indexes implemented: `messages(roomId)` + composite `(roomId, epoch, timestamp)`; `readReceipts(roomId)` + `messageId`.
- Messages are immutable after insert. No `status` column; no per-message `lastActivity` writes.
- `rooms` is latest-only and only updated on room creation or delete-all (`deleteEpoch`).
- `roomId` is `s.string()` (not `s.uuid()`) because permissions compare it with `session.identity.subject`, which the schema types as `string`. It still holds a UUID string.
- Client-generated message IDs use `db.upsert(app.messages, messageId, ...)`; `db.insert` returns a server-generated ID and is not used where the ID must be known before image upload.
- `readReceipts` are one row per `(messageId, deviceId)`. A receipt is inserted when the chat screen is open on that device (for received messages not yet marked by that device). A message is read if there is a receipt from any `deviceId` other than the sender's device.
- Delivery state is derived from local sync state (`wait({ tier: "global" })` / pending queue) and message existence; `sent`/`delivered` transitions are not persisted. Receipts are client-asserted; a modified client can claim a read. `senderDeviceId` and `readReceipts.deviceId` are local random device IDs, not Jazz identities.
- Message list currently loads all messages for the room with `useAll`, filters to the current epoch, and sorts ascending by timestamp. Pagination is not implemented; expected volume (1–2 messages/month) makes this acceptable. Timestamps are client-supplied; clock skew can reorder messages, but read receipts remain correct because they are per-message.
- Client state pruning removes `decrypted`, `imageBlobs`, and read-marking entries when messages disappear; timers and rate-limit maps are bounded/cleaned on unmount.

---

## 5. Images

- One image per message. Image bytes are stored encrypted in R2; only metadata/ciphertext references live in Jazz rows.
- Client pipeline:
  1. Accept paste, drag/drop, and file picker. On iOS, file input fallback is available because clipboard image paste is unreliable.
  2. Decode with `createImageBitmap` where available, falling back to `HTMLImageElement` for codecs/browsers it cannot decode. Reject inputs over 30 MB.
  3. Resize/compress to max dimension 1600 px and max ~1.85 MB encoded output. Current implementation encodes to JPEG (white background for transparency) and iteratively reduces quality/size. Format-aware preservation of PNG/GIF is not implemented; this is an accepted simplification.
  4. Encrypt bytes with `imageKey` + random `imageNonce`; AAD includes `v`, `roomId`, `messageId`, `epoch`, `senderDeviceId`, `timestamp`, `type="image"`.
  5. Upload encrypted bytes to `PUT /api/rooms/:roomId/messages/:messageId/image?epoch=<epoch>` using the session cookie; deterministic R2 key `media/rooms/{roomId}/{messageId}`.
  6. Insert the message row with `imageKey`, `imageNonce`, dimensions, `epoch`.
  7. Worker re-checks `deleteEpoch` after R2 put; stale uploads return `409 stale_epoch` and delete the R2 object.
  8. If the message row insert fails after the image PUT starts, the client immediately issues `DELETE` rollback (with `keepalive`). If that rollback fails (e.g. offline), it queues a durable `delete-image` outbox op and retries when online. Delete-one supersedes a queued `delete-image`; delete-all filters out all room ops.
- Serving:
  - `GET /api/rooms/:roomId/messages/:messageId/image` requires a valid room session and returns encrypted bytes.
  - Client fetches with `credentials: "include"`, decrypts in memory, and creates object URLs. Plaintext images are never stored in Cache API/SW cache.
  - Images are fetched/decrypted when their message renders; decrypted blobs/object URLs are cleaned up on unmount/delete. No IntersectionObserver lazy loading is implemented yet.
  - Full-size viewer on click, with safe-area-aware modal and close button; copy-to-clipboard converts to PNG (`blobToPng`) for Safari/iOS compatibility.
- R2 deletion:
  - Single message: delete exact key `media/rooms/{roomId}/{messageId}` (idempotent).
  - Delete-all: list objects under `media/rooms/{roomId}/` with pagination and delete in batches.
  - Daily cron `cleanupOrphanedImages()` lists `media/rooms/`, compares against all referenced message keys in Jazz, and deletes unreferenced objects older than 24 hours in batches of 1000. It is purely server-state driven, so rooms merely suspended/idle on iOS are never treated as orphaned.
  - R2 object versioning/lifecycle retention is disabled/not used so deleted images are not retained in versions.

---

## 6. Deletion and space reclamation

### Delete one message

1. Client confirms deletion in an anchored popover directly below the Delete control, stating that deletion applies to all users. The action menu (touch long-press on mobile, right-click context menu on desktop) opens next to the message bubble and offers the same Delete flow.
2. Client hides the message locally and sends:
   ```http
   DELETE /api/rooms/:roomId/messages/:messageId
   Cookie: solo_session=...
   ```
   Offline: queues in durable outbox and retries.
3. Worker verifies the session belongs to the room, erases the message row and its `readReceipts` via trusted `jazz.eraseRows(...)`, deletes the deterministic R2 key, and returns success.
4. Jazz sync propagates the erased row to connected clients; offline clients drop it on reconnect.
5. Client clears local row/image cache/object URLs.

### Delete all messages (keep room/seed/invite link)

1. Client asks for confirmation, then sends `DELETE /api/rooms/:roomId/messages`. Offline: queues.
2. Worker verifies session, increments `rooms.deleteEpoch` (latest-only update), erases all room messages and read receipts via `eraseRows`, and purges R2 under `media/rooms/{roomId}/` with pagination/batched deletes. No external queue/workflow is required.
3. Client calls `db.deleteClientStorage()` and reloads onto a clean local store, keeping the same room/seed/session usable. Seed/room metadata lives outside Jazz storage in `localStorage` (`solo-room-v1`).
4. Offline clients: on reconnect they receive the new `deleteEpoch`; local messages with `epoch < currentEpoch` and pending old-epoch inserts are dropped. Stale-epoch inserts are rejected by permissions. Messages inserted after the bump use the new epoch and survive.
5. Local client state for deleted messages is pruned; `delete-all` resets local Jazz storage.

### Space reclamation guarantees and measured behavior

- Images live in R2 and are deleted explicitly; R2 storage is freed. Failed uploads are rolled back immediately or via durable outbox; a daily cron sweeps remaining orphans older than 24 h.
- `.history("latest")` on all tables prevents row-version growth.
- `eraseRows()` removes current + historical content, leaving contentless tombstone rows. Measured with 60 messages of ~3 KiB: JazzCore grew to ~2.95 MiB in WAL before delete-all and ~3.26 MiB after delete-all; after `wal_checkpoint(TRUNCATE)` the SQLite file was ~600 KiB. `messages` retained 60 tombstone rows with content columns NULL (`_state = 11`), `messages__h` was empty, and `deleteEpoch` incremented.
- Delete-all is **logical erasure plus client store reset**, not guaranteed physical DO file compaction; SQLite reuses freed pages for future writes. At expected volume this is acceptable.
- Cloudflare SQLite DOs support point-in-time recovery up to 30 days; deleted data may remain recoverable in PITR/backups for that window. Do not claim immediate cryptographic erasure.
- D1 cleanup: the daily cron deletes expired `sessions` (`expires_at <= now`). `rooms` rows and Jazz/R2 room content persist until deleted; there is no inactivity TTL.
- Acceptance criteria verified in tests:
  - Message disappears for connected users immediately; offline users lose it on next sync.
  - Jazz queries/history return no message content after `eraseRows`.
  - R2 object is gone after single delete/delete-all/rollback.
  - Local IndexedDB/cache/object URLs no longer contain deleted items after reset.
  - Delete-all leaves the room usable for new messages with a new epoch.

---

## 7. PWA, service worker, and iOS

### Notifications removed

All push/VAPID/notification permission UI/badges/tab-blinking/background-sync code is removed. Read receipts and delivery indicators stay.

### Serwist configuration (shipped)

- `/jazz` and `/api` → `NetworkOnly`.
- Precache manifest generated at build time from `out/` (`scripts/build-sw.mjs`): **110 files, ~14.6 MiB**; includes browser plain WASM, broker worker, and app shell. Full `jazz_wasm_bg.wasm` is excluded from precache and runtime-cached on demand.
- Runtime caches use `solo-v2-*` names:
  - navigations: `NetworkFirst` (`solo-v2-pages`, 3 s timeout)
  - Jazz WASM/broker assets: `CacheFirst` (`solo-v2-jazz-runtime`, max 6 entries, 30 days)
  - Next static chunks: `StaleWhileRevalidate` (`solo-v2-js-chunks`, max 100 entries, 7 days)
  - images/fonts: `CacheFirst` (`solo-v2-assets`, max 100 entries, 30 days)
  - styles/scripts: `NetworkFirst` (`solo-v2-static`, 3 s timeout)
- Navigation fallback serves `/chat` for document requests; `/offline` remains the offline page.
- `skipWaiting: true` and `clientsClaim: true` are enabled; `ServiceWorkerRegistration` registers `/sw.js` with `scope: "/"`, `updateViaCache: "none"`, and calls `registration.update()` on `visibilitychange` (when visible) and `focus` to pick up updates after long iOS PWA suspension.
- Activate deletes legacy Classic caches (`pages-cache`, `js-chunks-cache`, `assets-cache`, `static-cache`).
- `scripts/postbuild-assets.mjs` renames hashed Jazz WASM/broker assets to canonical unhashed names and rewrites references, reducing `out/` from ~63 MiB to ~33 MiB and avoiding duplicate copies.
- `cleanupLegacyClassicData()` performs one-time removal of Classic localStorage keys (`solo-chat-*`, `solo-username`, notification keys), Classic IndexedDB databases (`jazz-storage`, `cojson`), and legacy caches while preserving new-format data; covered by `tests/e2e/legacy-cleanup.mjs`.
- Old `?room=` and `?new=` links redirect to `/`.

### iOS PWA behavior

- Manifest declares stable `id: "/"`, `start_url: "/"`, `scope: "/"`, `display: "standalone"`.
- `#v`/`#r`/`#k` invite fragments are parsed on initial load and scrubbed after reading.
- Safe areas: chat and auth headers use `safe-top` (`env(safe-area-inset-top)`) so controls clear the status bar/selfie camera. Seed panel and full-size image viewer use `.safe-modal` (all-side safe insets) and `.safe-close` for close controls.
- Startup requests `navigator.storage.persist()` where supported.
- Long-press is touch-only (`PointerEvent` with `pointerType === "touch"`); holding a desktop mouse button does **not** trigger it. Desktop uses `onContextMenu` (right-click) to open the same action menu.
- Action menu is an anchored popover next to the message bubble, not a bottom sheet/modal.
- Image clipboard copy converts to PNG for Safari/iOS.
- Real-iPhone PWA verification completed; core flows, safe areas, offline behavior, images, long-press, delete confirmation, and sign-out/rejoin worked well.

---

## 8. Implementation and verification record

All migration phases are complete:

- **Phase 0 spike**: Jazz 2 `2.0.0-beta.11` on Cloudflare Worker with D1/R2/DO; static export via Workers Assets; create/join/sync/text/receipts/delete/delete-all/images verified.
- **Phase 1 backend**: schema, permissions, migrations, seed KDF, AES-GCM/AAD, auth/session hardening, API routes, R2 image flow, epoch enforcement, rate limits.
- **Phase 2 client**: Jazz 2 local-first provider, single-room create/join/new-chat/sign-out flows, encrypted messages/images, read receipts, delete one/delete-all with durable outbox, legacy cleanup.
- **Phase 3 PWA/iOS**: Serwist precache/runtime caching, legacy cache cleanup, manifest/scope/id, safe areas, anchored action/confirm popovers, touch-vs-desktop input handling, PWA update checks.
- **Phase 4 cutover/retirement**: production D1 `solo-db`, R2 `solo-media`, Worker `solo-push` on `https://solo-chat.mmdev.uk`; old `solo-push.mmdev.uk` domain removed; old Pages project deleted; relay DNS/tunnel and `oracle-vm` tunnel deleted; staging environment removed; old VAPID secrets/KV removed; production test data purged after verification.
- **Phase 5 operations/hardening**: daily cron cleans expired sessions and orphaned R2 images; failed image uploads roll back immediately or via durable outbox; client state pruning/timer cleanup/bounded rate-limit map; Jazz Inspector UI stub keeps Worker bundle well under limit; CI and e2e suite green; real iPhone PWA verified.

### Tests and CI

- Unit tests (`npm run test:unit`, 11 tests): fixed BIP-39/HKDF vectors, seed normalization/validation, domain-separated keys, base64url helpers, invite parsing, AES-GCM text/image round-trip + AAD tamper rejection, outbox idempotency/delete-all superseding/image cleanup/retry behavior.
- E2E tests (`npm run test:e2e:local`, Playwright Chromium, local Wrangler on port 8790):
  - `smoke.mjs`: health, cross-origin rejection, create/join, sync, images, viewer, right-click delete, delete-all + post-delete send, invite auto-join, logout revocation.
  - `actions.mjs`: long-press/right-click action menu, copy, PNG clipboard, delete image, popover positioning.
  - `images.mjs`: upload/encrypt/decrypt, second device, clipboard paste, single/delete-all image propagation, post-delete send, failed-upload rollback queued/retried and immediate.
  - `hardening-offline.mjs`: opaque session cookie, cross-origin/stale-epoch/wrong-room/unauth rejection, offline delete-one/delete-all, outbox flush, new-chat replacement, logout.
  - `signout.mjs`: local wipe, session revocation, other-device room survival, rejoin with saved seed.
  - `legacy-cleanup.mjs`: Classic storage/database/cache cleanup and `?room=` redirect.
- CI (`.github/workflows/ci.yml`, `ubuntu-24.04`, Node 22): `npm ci`, Inspector stub check, Playwright Chromium install, `generate:check`, typecheck, build, unit tests, local e2e.
- Production verification: health, Inspector 404/API 401, production smoke test passed; test data purged; CI green on `main`.
- Real iPhone PWA verification completed by the user.

### Known simplifications / optional future work

- Message list loads all room messages (no cursor pagination) and images decrypt when rendered (no IntersectionObserver lazy loading); acceptable at expected volume.
- Images are always re-encoded to JPEG (no PNG/GIF preservation); max dimension 1600 px, max ~1.85 MB.
- Delete-all uses the browser confirm dialog; delete-one uses the anchored confirmation popover.
- No automated export/backup/restore drill or persistent Workers Logs/alerting enabled yet.
- `MIGRATION_PLAN.md` now reflects the shipped state; staging is retired, so future upgrades should provision a temporary staging environment or test locally before production.
- Old installed PWAs from the deleted `solo-chat.pages.dev` origin do not auto-update; users must reinstall from `https://solo-chat.mmdev.uk`.

---

## 9. Free-tier and minimal-usage notes

Expected volume: **~1–2 messages/month**. Cloudflare free-tier access limits checked against current docs and production analytics:

| Service | Free-tier limit | Observed heavy test day | Notes |
|---|---|---|---|
| Workers requests | 100,000/day | ~6,194 (~6%) | Static assets are free/unlimited and do not count |
| Workers CPU | 10 ms/invocation | Avg ~5.2 ms, p50 ~0.44 ms | Tightest limit; occasional Jazz/WASM/DO spikes; no exceeded-CPU errors recorded |
| Worker size | 64 MiB | ~20.0 MiB uncompressed / ~7.8 MiB gzip | After Inspector UI stub |
| Cron triggers | 5/account | 1 daily | `23 3 * * *` |
| Durable Objects requests | 100,000/day | ~4,119 | `JazzCore` |
| DO rows read / written | 5M / 100k per day | ~112,648 / ~4,858 | Heavy test day |
| DO duration | 13,000 GB-s/day | ~13.49 GB-s | Heavy test day |
| DO storage | 5 GB total | ~0.42 MB | Production rollup |
| D1 rows read / written | 5M / 100k per day | ~869 / ~673 | Heavy test day |
| R2 Class A / Class B | 1M / 10M per month | ~87 / ~78 | Heavy test day |
| R2 storage | 10 GB-month | Empty after test cleanup | Encrypted images only |

- No paid-plan fallbacks or per-message cost budgets are needed at expected volume.
- Safety rails in place: plaintext size limits, image size/dimension limits, basic per-isolate rate limits, batched delete-all/R2 list-delete, no per-message `rooms.lastActivity` writes, `.history("latest")` everywhere, daily expired-session/orphan-image cleanup, no persistent Workers Logs/R2 versioning.
- R2 free tier requires a payment method on file; usage remains within the free allotment.

---

## 10. Main risks

| Risk | Mitigation / current status |
|---|---|
| Jazz 2 Cloudflare integration is experimental (beta.11) | Version pinned; `generate:check`, CI, production smoke; app-level crypto/API independent. Jazz upgrades fail the Inspector stub guard until reviewed. Fallback remains Yjs/Automerge + per-room DO if needed. |
| Worker script/CPU does not fit Free plan | Inspector stub reduces bundle to ~20 MiB; Worker startup ~23 ms; CPU 10 ms/invocation is monitored and remains below limit on average. |
| DO physical compaction does not shrink file | Measured and documented; latest-only tables + R2; delete-all is logical erasure; pages reused; PITR 30-day caveat documented. |
| Delete-all/offline concurrency resurrects messages | Room `deleteEpoch`; clients filter/drop stale epochs; Worker rejects stale-epoch inserts; covered by tests. |
| Local storage does not shrink / `deleteClientStorage` too broad | Delete-all resets client storage; sign-out wipes local room/IndexedDB data; seed/room metadata stored separately; real iPhone verified. |
| Auth/permission bypass or cross-room access | Opaque session cookie hashed in D1; `userId = roomId`; permissions compare `roomId = session.identity.subject`; epoch enforced by `exists rooms(...)`; negative tests in CI. |
| Seed/URL/key leakage | No secrets in logs/query/path; fragment scrubbed; no third-party scripts; URL documented as bearer capability. |
| Read receipts wrong with clock skew/offline messages | Per-message receipts instead of watermark; delivery derived from sync state. |
| Image upload/delete races and orphans | Deterministic R2 keys; epoch check after upload; immediate rollback + durable `delete-image` outbox; daily 24 h orphan sweep; R2 versioning not used. |
| iOS PWA storage/WASM/shared-worker issues | Precache plain WASM/chunks; storage persist; safe areas; real iPhone PWA verification passed. |
| Same-domain cutover strands old cached PWAs | Legacy caches/DBs cleaned on activation/startup; SW update checks on resume/focus; old `?room=` redirects; old `solo-chat.pages.dev` deleted. |
| PITR/backups retain deleted data | Documented 30-day PITR caveat; R2 versioning not used; no claim of cryptographic erasure. |
| Lost seed/device | No recovery by design; onboarding requires confirming seed saved; new chat/new seed flow. |
| Account-wide Cloudflare limits shared with other projects | Solo's footprint is tiny; limits apply account-wide, so monitor account total if other projects grow. |

---

## 11. Final go/no-go verification checklist (met)

1. Jazz 2 Worker deploys and serves local-first sync/API on the Free plan; static export connects via `/jazz`; iOS PWA verified on real device. ✅
2. `eraseRows()` removes row + history and propagates deletion to online and offline clients on reconnect; DO storage behavior measured and documented. ✅
3. Delete-all epoch flow handles concurrent/stale offline inserts without resurrection; local storage reset verified. ✅
4. Jazz 2 permissions enforce room isolation; negative tests cover cross-room, stale/future epochs, `rooms` updates, row deletes, unauth image/delete access. ✅
5. Seed derivation + AES-GCM/AAD + D1 lookup/auth works with fixed test vectors; no seed/encryption key/plaintext leaks to Worker/R2/logs; invite URL and 12-word seed produce identical keys. ✅
6. R2 encrypted upload/fetch/delete with auth works; image race/orphan cleanup works; R2 versioning not used. ✅
7. Same-domain clean-start cutover works: old Classic data/caches cleaned, old `?room=` links redirect, new SW updates installed PWA, old relay/Pages/staging retired. ✅
8. Worker bundle comfortably below 64 MiB and CI green; rollback path available via Cloudflare Worker versions and git history. ✅
