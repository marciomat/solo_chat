import { createJazz } from "jazz-tools/backend";
import { durableObjects, jazzWorker, r2, type JazzWorkerEnv } from "jazz-tools/cloudflare";
import { app } from "../../jazz.generated";
import permissions from "../../jazz.permissions.json" with { type: "json" };

interface Env extends JazzWorkerEnv {
  JAZZ_BLOBS: NonNullable<JazzWorkerEnv["JAZZ_BLOBS"]>;
  DB: D1Database;
}

const COOKIE_NAME = "solo_room";
const COOKIE_MAX_AGE = 60 * 60 * 24 * 365;

function base64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromBase64Url(value: string): Uint8Array | null {
  try {
    const padded = value.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((value.length + 3) % 4);
    const binary = atob(padded);
    return Uint8Array.from(binary, (char) => char.charCodeAt(0));
  } catch {
    return null;
  }
}

async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function readCookie(request: Request, name: string): string | null {
  const header = request.headers.get("cookie");
  if (!header) return null;
  for (const part of header.split(";")) {
    const [key, ...rest] = part.trim().split("=");
    if (key === name) return rest.join("=");
  }
  return null;
}

function sessionCookie(roomId: string, authToken: string, request: Request): string {
  const secure = new URL(request.url).protocol === "https:" ? "; Secure" : "";
  return `${COOKIE_NAME}=${roomId}.${authToken}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${COOKIE_MAX_AGE}${secure}`;
}

async function verifyCredential(env: Env, request: Request): Promise<{ roomId: string; authToken: string } | null> {
  const authHeader = request.headers.get("authorization");
  const raw =
    authHeader?.startsWith("Bearer ")
      ? authHeader.slice("Bearer ".length).trim()
      : readCookie(request, COOKIE_NAME);
  if (!raw) return null;
  const dot = raw.indexOf(".");
  if (dot <= 0) return null;
  const roomId = raw.slice(0, dot);
  const authToken = raw.slice(dot + 1);
  if (!/^[0-9a-f-]{36}$/i.test(roomId)) return null;
  const tokenBytes = fromBase64Url(authToken);
  if (!tokenBytes || tokenBytes.length !== 32) return null;
  const authHash = await sha256Hex(authToken);
  const row = await env.DB.prepare("SELECT auth_hash FROM rooms WHERE room_id = ?")
    .bind(roomId)
    .first<{ auth_hash: string }>();
  if (!row || row.auth_hash !== authHash) return null;
  return { roomId, authToken };
}

function validToken(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const bytes = fromBase64Url(value);
  return bytes !== null && bytes.length === 32;
}

function json(data: unknown, init: ResponseInit = {}): Response {
  return new Response(JSON.stringify(data), {
    ...init,
    headers: { "content-type": "application/json", ...(init.headers ?? {}) },
  });
}

const worker = jazzWorker(
  (env: Env) => {
    const jazz = createJazz({
      app,
      permissions,
      store: durableObjects({ binding: env.JAZZ, lifecycle: "hibernate" }),
      authenticate: async (request) => {
        const verified = await verifyCredential(env, request);
        if (!verified) return null;
        return {
          userId: verified.roomId,
          expiresAt: Math.floor(Date.now() / 1000) + COOKIE_MAX_AGE,
        };
      },
    });

    const fetchHandler = async (request: Request): Promise<Response> => {
      const url = new URL(request.url);
      const path = url.pathname;

      if (path === "/api/health") {
        return json({ ok: true });
      }

      if (path === "/api/rooms" && request.method === "POST") {
        const body = (await request.json().catch(() => null)) as
          | { seedLookup?: unknown; authToken?: unknown }
          | null;
        if (!body || !validToken(body.seedLookup) || !validToken(body.authToken)) {
          return json({ error: "invalid_request" }, { status: 400 });
        }
        const authHash = await sha256Hex(body.authToken);
        let row = await env.DB.prepare("SELECT room_id, auth_hash FROM rooms WHERE seed_lookup = ?")
          .bind(body.seedLookup)
          .first<{ room_id: string; auth_hash: string }>();

        if (row) {
          if (row.auth_hash !== authHash) return json({ error: "seed_conflict" }, { status: 409 });
        } else {
          const roomId = crypto.randomUUID();
          try {
            await env.DB.prepare(
              "INSERT INTO rooms (room_id, seed_lookup, auth_hash, created_at) VALUES (?, ?, ?, ?)",
            )
              .bind(roomId, body.seedLookup, authHash, Date.now())
              .run();
            row = { room_id: roomId, auth_hash: authHash };
          } catch {
            row = await env.DB.prepare("SELECT room_id, auth_hash FROM rooms WHERE seed_lookup = ?")
              .bind(body.seedLookup)
              .first<{ room_id: string; auth_hash: string }>();
            if (!row || row.auth_hash !== authHash) return json({ error: "seed_conflict" }, { status: 409 });
          }
        }

        const client = await jazz.createClient();
        try {
          await jazz.createAccountFor(row.room_id);
          const existing = await client.db.all(app.rooms.where({ roomId: row.room_id }));
          if (existing.length === 0) {
            await client.db
              .upsert(app.rooms, row.room_id, {
                roomId: row.room_id,
                createdAt: new Date(),
                deleteEpoch: 0,
              })
              .wait({ tier: "global" });
          }
        } finally {
          await client.close();
        }

        return json(
          { roomId: row.room_id },
          { headers: { "set-cookie": sessionCookie(row.room_id, body.authToken, request) } },
        );
      }

      if (path === "/api/rooms/join" && request.method === "POST") {
        const body = (await request.json().catch(() => null)) as
          | { seedLookup?: unknown; authToken?: unknown }
          | null;
        if (!body || !validToken(body.seedLookup) || !validToken(body.authToken)) {
          return json({ error: "invalid_request" }, { status: 400 });
        }
        const authHash = await sha256Hex(body.authToken);
        const row = await env.DB.prepare("SELECT room_id, auth_hash FROM rooms WHERE seed_lookup = ?")
          .bind(body.seedLookup)
          .first<{ room_id: string; auth_hash: string }>();
        if (!row) return json({ error: "not_found" }, { status: 404 });
        if (row.auth_hash !== authHash) return json({ error: "invalid_auth" }, { status: 403 });
        await jazz.createAccountFor(row.room_id);
        return json(
          { roomId: row.room_id },
          { headers: { "set-cookie": sessionCookie(row.room_id, body.authToken, request) } },
        );
      }

      const joinMatch = path.match(/^\/api\/rooms\/([0-9a-f-]{36})\/join$/i);
      if (joinMatch && request.method === "POST") {
        const roomId = joinMatch[1];
        const body = (await request.json().catch(() => null)) as { authToken?: unknown } | null;
        if (!body || !validToken(body.authToken)) return json({ error: "invalid_request" }, { status: 400 });
        const authHash = await sha256Hex(body.authToken);
        const row = await env.DB.prepare("SELECT auth_hash FROM rooms WHERE room_id = ?")
          .bind(roomId)
          .first<{ auth_hash: string }>();
        if (!row) return json({ error: "not_found" }, { status: 404 });
        if (row.auth_hash !== authHash) return json({ error: "invalid_auth" }, { status: 403 });
        await jazz.createAccountFor(roomId);
        return json(
          { roomId },
          { headers: { "set-cookie": sessionCookie(roomId, body.authToken, request) } },
        );
      }

      const verified = await verifyCredential(env, request);
      if (!verified) return json({ error: "unauthorized" }, { status: 401 });
      const { roomId } = verified;

      const imageMatch = path.match(/^\/api\/rooms\/([0-9a-f-]{36})\/messages\/([0-9a-f-]{36})\/image$/i);
      if (imageMatch) {
        if (imageMatch[1] !== roomId) return json({ error: "forbidden" }, { status: 403 });
        const messageId = imageMatch[2];
        const key = `media/rooms/${roomId}/${messageId}`;
        if (request.method === "PUT") {
          const epoch = Number(url.searchParams.get("epoch"));
          if (!Number.isInteger(epoch)) return json({ error: "missing_epoch" }, { status: 400 });
          const bytes = new Uint8Array(await request.arrayBuffer());
          if (bytes.length === 0 || bytes.length > 2 * 1024 * 1024) {
            return json({ error: "invalid_image_size" }, { status: 413 });
          }
          const client = await jazz.createClient();
          try {
            const rooms = await client.db.all(app.rooms.where({ roomId }));
            if (rooms.length === 0) return json({ error: "not_found" }, { status: 404 });
            if (rooms[0].deleteEpoch !== epoch) {
              return json({ error: "stale_epoch" }, { status: 409 });
            }
            await env.JAZZ_BLOBS.put(key, bytes, { httpMetadata: { contentType: "application/octet-stream" } });
            // Re-check after the put: a concurrent delete-all can bump the epoch while the upload is in flight.
            const roomsAfter = await client.db.all(app.rooms.where({ roomId }));
            if (roomsAfter.length === 0 || roomsAfter[0].deleteEpoch !== epoch) {
              await env.JAZZ_BLOBS.delete(key);
              return json({ error: "stale_epoch" }, { status: 409 });
            }
            return json({ ok: true });
          } finally {
            await client.close();
          }
        }
        if (request.method === "GET") {
          const object = await env.JAZZ_BLOBS.get(key);
          if (!object) return json({ error: "not_found" }, { status: 404 });
          return new Response(object.body, {
            headers: {
              "content-type": "application/octet-stream",
              "cache-control": "no-store",
            },
          });
        }
        if (request.method === "DELETE") {
          await env.JAZZ_BLOBS.delete(key);
          return json({ ok: true });
        }
      }

      const deleteAllMatch = path.match(/^\/api\/rooms\/([0-9a-f-]{36})\/messages$/i);
      if (deleteAllMatch && request.method === "DELETE") {
        if (deleteAllMatch[1] !== roomId) return json({ error: "forbidden" }, { status: 403 });
        const client = await jazz.createClient();
        try {
          const rooms = await client.db.all(app.rooms.where({ roomId }));
          if (rooms.length === 0) return json({ error: "not_found" }, { status: 404 });
          const nextEpoch = (rooms[0].deleteEpoch ?? 0) + 1;
          await client.db
            .update(app.rooms, rooms[0].id, { deleteEpoch: nextEpoch })
            .wait({ tier: "global" });
          const messages = await client.db.all(app.messages.where({ roomId }));
          const messageIds = messages.map((message) => message.id);
          if (messageIds.length > 0) await jazz.eraseRows(app.messages, messageIds);
          const receipts = await client.db.all(app.readReceipts.where({ roomId }));
          const receiptIds = receipts.map((receipt) => receipt.id);
          if (receiptIds.length > 0) await jazz.eraseRows(app.readReceipts, receiptIds);
          const prefix = `media/rooms/${roomId}/`;
          let cursor: string | undefined;
          do {
            const listed = await env.JAZZ_BLOBS.list({ prefix, cursor });
            if (listed.objects.length > 0) {
              await env.JAZZ_BLOBS.delete(listed.objects.map((object) => object.key));
            }
            cursor = listed.truncated ? listed.cursor : undefined;
          } while (cursor);
          return json({ ok: true, deleteEpoch: nextEpoch });
        } finally {
          await client.close();
        }
      }

      const deleteOneMatch = path.match(/^\/api\/rooms\/([0-9a-f-]{36})\/messages\/([0-9a-f-]{36})$/i);
      if (deleteOneMatch && request.method === "DELETE") {
        if (deleteOneMatch[1] !== roomId) return json({ error: "forbidden" }, { status: 403 });
        const messageId = deleteOneMatch[2];
        const client = await jazz.createClient();
        try {
          const messages = await client.db.all(app.messages.where({ id: messageId }));
          const message = messages.find((row) => row.roomId === roomId);
          if (!message) return json({ error: "not_found" }, { status: 404 });
          const receipts = await client.db.all(app.readReceipts.where({ roomId, messageId }));
          if (receipts.length > 0) await jazz.eraseRows(app.readReceipts, receipts.map((row) => row.id));
          await jazz.eraseRows(app.messages, [messageId]);
          await env.JAZZ_BLOBS.delete(`media/rooms/${roomId}/${messageId}`);
          return json({ ok: true });
        } finally {
          await client.close();
        }
      }

      return json({ error: "not_found" }, { status: 404 });
    };

    return { jazz, fetch: fetchHandler };
  },
  { blobs: (env: Env) => r2(env.JAZZ_BLOBS) },
);

export const { JazzCore, JazzBackend } = worker;
export default worker;
