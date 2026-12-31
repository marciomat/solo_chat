import { createJazz } from "jazz-tools/backend";
import { durableObjects, jazzWorker, r2, type JazzWorkerEnv } from "jazz-tools/cloudflare";
import { app } from "../../jazz.generated";
import permissions from "../../jazz.permissions.json" with { type: "json" };

interface Env extends JazzWorkerEnv {
  JAZZ_BLOBS: NonNullable<JazzWorkerEnv["JAZZ_BLOBS"]>;
  DB: D1Database;
}

const SESSION_COOKIE = "solo_session";
const LEGACY_COOKIE = "solo_room";
const SESSION_TTL_SECONDS = 60 * 60 * 24 * 180;
const MAX_JSON_BODY_BYTES = 16 * 1024;
const MAX_IMAGE_BYTES = 2 * 1024 * 1024;
const RATE_WINDOW_MS = 60_000;
const ORPHAN_IMAGE_GRACE_MS = 24 * 60 * 60 * 1000;
const RATE_LIMITS = {
  join: 60,
  image: 120,
  delete: 120,
};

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

function sameOrigin(request: Request): boolean {
  const origin = request.headers.get("origin");
  if (!origin) return true;
  try {
    return origin === new URL(request.url).origin;
  } catch {
    return false;
  }
}

function sessionCookie(token: string, request: Request): string {
  const secure = new URL(request.url).protocol === "https:" ? "; Secure" : "";
  return `${SESSION_COOKIE}=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${SESSION_TTL_SECONDS}${secure}`;
}

function clearCookieHeaders(request: Request): string[] {
  const secure = new URL(request.url).protocol === "https:" ? "; Secure" : "";
  return [SESSION_COOKIE, LEGACY_COOKIE].map(
    (name) => `${name}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0${secure}`,
  );
}

function json(data: unknown, init: ResponseInit = {}): Response {
  const headers = new Headers(init.headers);
  if (!headers.has("content-type")) headers.set("content-type", "application/json");
  return new Response(JSON.stringify(data), { ...init, headers });
}

function jsonWithCookies(data: unknown, cookies: string[], init: ResponseInit = {}): Response {
  const headers = new Headers(init.headers);
  for (const cookie of cookies) headers.append("set-cookie", cookie);
  return json(data, { ...init, headers });
}

async function readJson(
  request: Request,
): Promise<{ ok: true; value: unknown } | { ok: false; status: number; error: string }> {
  const contentLength = request.headers.get("content-length");
  if (contentLength && Number(contentLength) > MAX_JSON_BODY_BYTES) {
    return { ok: false, status: 413, error: "payload_too_large" };
  }
  const text = await request.text();
  if (new TextEncoder().encode(text).length > MAX_JSON_BODY_BYTES) {
    return { ok: false, status: 413, error: "payload_too_large" };
  }
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch {
    return { ok: false, status: 400, error: "invalid_json" };
  }
}

const rateBuckets = new Map<string, { count: number; resetAt: number }>();

function checkRateLimit(request: Request, bucket: keyof typeof RATE_LIMITS): boolean {
  const ip = request.headers.get("cf-connecting-ip") ?? "local";
  const key = `${bucket}:${ip}`;
  const now = Date.now();
  const current = rateBuckets.get(key);
  if (!current || current.resetAt <= now) {
    rateBuckets.set(key, { count: 1, resetAt: now + RATE_WINDOW_MS });
    if (rateBuckets.size > 5000) {
      for (const [entryKey, entry] of rateBuckets) {
        if (entry.resetAt <= now) rateBuckets.delete(entryKey);
      }
      while (rateBuckets.size > 5000) {
        const oldestKey = rateBuckets.keys().next().value;
        if (oldestKey === undefined) break;
        rateBuckets.delete(oldestKey);
      }
    }
    return true;
  }
  if (current.count >= RATE_LIMITS[bucket]) return false;
  current.count += 1;
  return true;
}

function validToken(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const bytes = fromBase64Url(value);
  return bytes !== null && bytes.length === 32;
}

async function createSession(env: Env, roomId: string): Promise<{ token: string; expiresAt: number }> {
  const token = base64Url(crypto.getRandomValues(new Uint8Array(32)));
  const hash = await sha256Hex(token);
  const now = Math.floor(Date.now() / 1000);
  const expiresAt = now + SESSION_TTL_SECONDS;
  await env.DB.prepare("DELETE FROM sessions WHERE expires_at <= ?").bind(now).run();
  await env.DB.prepare(
    "INSERT INTO sessions (session_hash, room_id, created_at, expires_at) VALUES (?, ?, ?, ?)",
  )
    .bind(hash, roomId, now, expiresAt)
    .run();
  return { token, expiresAt };
}

async function verifySession(
  env: Env,
  request: Request,
): Promise<{ roomId: string; sessionHash: string; expiresAt: number } | null> {
  const authHeader = request.headers.get("authorization");
  const raw = authHeader?.startsWith("Bearer ")
    ? authHeader.slice("Bearer ".length).trim()
    : readCookie(request, SESSION_COOKIE);
  if (!raw) return null;
  if (!validToken(raw)) return null;
  const hash = await sha256Hex(raw);
  const row = await env.DB.prepare("SELECT room_id, expires_at FROM sessions WHERE session_hash = ?")
    .bind(hash)
    .first<{ room_id: string; expires_at: number }>();
  if (!row) return null;
  const now = Math.floor(Date.now() / 1000);
  if (row.expires_at <= now) {
    await env.DB.prepare("DELETE FROM sessions WHERE session_hash = ?").bind(hash).run();
    return null;
  }
  return { roomId: row.room_id, sessionHash: hash, expiresAt: row.expires_at };
}

function makeJazz(env: Env) {
  return createJazz({
    app,
    permissions,
    store: durableObjects({ binding: env.JAZZ, lifecycle: "hibernate" }),
    authenticate: async (request) => {
      const verified = await verifySession(env, request);
      if (!verified) return null;
      return {
        userId: verified.roomId,
        expiresAt: verified.expiresAt,
      };
    },
  });
}

const worker = jazzWorker(
  (env: Env) => {
    const jazz = makeJazz(env);

    const fetchHandler = async (request: Request): Promise<Response> => {
      const url = new URL(request.url);
      const path = url.pathname;

      if (path.startsWith("/api/") && !sameOrigin(request)) {
        return json({ error: "invalid_origin" }, { status: 403 });
      }

      if (path === "/api/health") {
        return json({ ok: true });
      }

      if (path === "/api/rooms" && request.method === "POST") {
        if (!checkRateLimit(request, "join")) return json({ error: "rate_limited" }, { status: 429 });
        const parsed = await readJson(request);
        if (!parsed.ok) return json({ error: parsed.error }, { status: parsed.status });
        const body = parsed.value as { seedLookup?: unknown; authToken?: unknown } | null;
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

        const session = await createSession(env, row.room_id);
        return jsonWithCookies({ roomId: row.room_id }, [sessionCookie(session.token, request)]);
      }

      if (path === "/api/rooms/join" && request.method === "POST") {
        if (!checkRateLimit(request, "join")) return json({ error: "rate_limited" }, { status: 429 });
        const parsed = await readJson(request);
        if (!parsed.ok) return json({ error: parsed.error }, { status: parsed.status });
        const body = parsed.value as { seedLookup?: unknown; authToken?: unknown } | null;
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
        const session = await createSession(env, row.room_id);
        return jsonWithCookies({ roomId: row.room_id }, [sessionCookie(session.token, request)]);
      }

      const joinMatch = path.match(/^\/api\/rooms\/([0-9a-f-]{36})\/join$/i);
      if (joinMatch && request.method === "POST") {
        if (!checkRateLimit(request, "join")) return json({ error: "rate_limited" }, { status: 429 });
        const roomId = joinMatch[1];
        const parsed = await readJson(request);
        if (!parsed.ok) return json({ error: parsed.error }, { status: parsed.status });
        const body = parsed.value as { authToken?: unknown } | null;
        if (!body || !validToken(body.authToken)) return json({ error: "invalid_request" }, { status: 400 });
        const authHash = await sha256Hex(body.authToken);
        const row = await env.DB.prepare("SELECT auth_hash FROM rooms WHERE room_id = ?")
          .bind(roomId)
          .first<{ auth_hash: string }>();
        if (!row) return json({ error: "not_found" }, { status: 404 });
        if (row.auth_hash !== authHash) return json({ error: "invalid_auth" }, { status: 403 });
        await jazz.createAccountFor(roomId);
        const session = await createSession(env, roomId);
        return jsonWithCookies({ roomId }, [sessionCookie(session.token, request)]);
      }

      if (path === "/api/session/logout" && request.method === "POST") {
        const verified = await verifySession(env, request);
        if (verified) {
          await env.DB.prepare("DELETE FROM sessions WHERE session_hash = ?")
            .bind(verified.sessionHash)
            .run();
        }
        return jsonWithCookies({ ok: true }, clearCookieHeaders(request));
      }

      const verified = await verifySession(env, request);
      if (!verified) return json({ error: "unauthorized" }, { status: 401 });
      const { roomId } = verified;

      const imageMatch = path.match(/^\/api\/rooms\/([0-9a-f-]{36})\/messages\/([0-9a-f-]{36})\/image$/i);
      if (imageMatch) {
        if (imageMatch[1] !== roomId) return json({ error: "forbidden" }, { status: 403 });
        const messageId = imageMatch[2];
        const key = `media/rooms/${roomId}/${messageId}`;
        if (request.method === "PUT") {
          if (!checkRateLimit(request, "image")) return json({ error: "rate_limited" }, { status: 429 });
          const epoch = Number(url.searchParams.get("epoch"));
          if (!Number.isInteger(epoch)) return json({ error: "missing_epoch" }, { status: 400 });
          const contentLength = request.headers.get("content-length");
          if (contentLength && Number(contentLength) > MAX_IMAGE_BYTES) {
            return json({ error: "invalid_image_size" }, { status: 413 });
          }
          const bytes = new Uint8Array(await request.arrayBuffer());
          if (bytes.length === 0 || bytes.length > MAX_IMAGE_BYTES) {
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
        if (!checkRateLimit(request, "delete")) return json({ error: "rate_limited" }, { status: 429 });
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
        if (!checkRateLimit(request, "delete")) return json({ error: "rate_limited" }, { status: 429 });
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

async function cleanupOrphanedImages(env: Env): Promise<void> {
  const jazz = makeJazz(env);
  const client = await jazz.createClient();
  try {
    const messages = await client.db.all(app.messages);
    const referenced = new Set(
      messages.map((message) => `media/rooms/${message.roomId}/${message.id}`),
    );
    const cutoff = Date.now() - ORPHAN_IMAGE_GRACE_MS;
    const orphanKeys: string[] = [];
    let cursor: string | undefined;
    do {
      const listed = await env.JAZZ_BLOBS.list({ prefix: "media/rooms/", cursor });
      for (const object of listed.objects) {
        if (object.uploaded.getTime() <= cutoff && !referenced.has(object.key)) {
          orphanKeys.push(object.key);
        }
      }
      cursor = listed.truncated ? listed.cursor : undefined;
    } while (cursor);
    for (let i = 0; i < orphanKeys.length; i += 1000) {
      await env.JAZZ_BLOBS.delete(orphanKeys.slice(i, i + 1000));
    }
  } finally {
    await client.close();
  }
}

async function runScheduledCleanup(env: Env): Promise<void> {
  const now = Math.floor(Date.now() / 1000);
  const results = await Promise.allSettled([
    env.DB.prepare("DELETE FROM sessions WHERE expires_at <= ?").bind(now).run(),
    cleanupOrphanedImages(env),
  ]);
  for (const result of results) {
    if (result.status === "rejected") {
      console.error("scheduled cleanup failed", result.reason);
    }
  }
}

export const { JazzCore, JazzBackend } = worker;
export default {
  fetch: worker.fetch,
  scheduled(_controller: ScheduledController, env: Env, ctx: ExecutionContext) {
    ctx.waitUntil(runScheduledCleanup(env));
  },
};
