import type { Env, PushSubscriptionData, PushPayload } from "./types";
import { sendPushToAll } from "./push";

interface TriggerPushRequest {
  subscriptions: PushSubscriptionData[];
  message: PushPayload;
}

interface RoomAliasRequest {
  alias?: string;
  roomId?: string;
}

interface RoomAliasRecord {
  roomId: string;
  createdAt: number;
}

const ROOM_ALIAS_PATTERN = /^[a-z]+(?:_[a-z]+){2,7}$/;
const JAZZ_ROOM_ID_PATTERN = /^co_z[A-Za-z0-9]+$/;

function normalizeRoomAlias(alias: string): string {
  return alias.trim().toLowerCase().replace(/[\s-]+/g, "_");
}

function jsonResponse(body: unknown, init: ResponseInit = {}): Response {
  return new Response(JSON.stringify(body), {
    ...init,
    headers: {
      "Content-Type": "application/json",
      ...(init.headers || {}),
    },
  });
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    // CORS headers for all responses
    const corsHeaders = {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type",
    };

    // Handle CORS preflight
    if (request.method === "OPTIONS") {
      return new Response(null, { headers: corsHeaders });
    }

    // Health check endpoint
    if (url.pathname === "/health") {
      return new Response(JSON.stringify({ status: "ok", version: "1.0.0" }), {
        headers: { "Content-Type": "application/json", ...corsHeaders },
      });
    }

    // VAPID public key endpoint (for PWA to fetch)
    if (url.pathname === "/vapid-public-key") {
      if (!env.VAPID_PUBLIC_KEY) {
        return jsonResponse({ error: "VAPID not configured" }, {
          status: 500,
          headers: corsHeaders,
        });
      }
      return jsonResponse({ key: env.VAPID_PUBLIC_KEY }, { headers: corsHeaders });
    }

    if (url.pathname.startsWith("/room-alias/") && request.method === "GET") {
      if (!env.ROOM_ALIASES) {
        return jsonResponse({ error: "Room aliases not configured" }, {
          status: 503,
          headers: corsHeaders,
        });
      }

      const alias = normalizeRoomAlias(decodeURIComponent(url.pathname.replace("/room-alias/", "")));
      if (!ROOM_ALIAS_PATTERN.test(alias)) {
        return jsonResponse({ error: "Invalid room alias" }, {
          status: 400,
          headers: corsHeaders,
        });
      }

      const record = await env.ROOM_ALIASES.get<RoomAliasRecord>(`alias:${alias}`, "json");
      if (!record) {
        return jsonResponse({ error: "Room alias not found" }, {
          status: 404,
          headers: corsHeaders,
        });
      }

      return jsonResponse({ alias, roomId: record.roomId }, { headers: corsHeaders });
    }

    if (url.pathname === "/room-alias" && request.method === "POST") {
      if (!env.ROOM_ALIASES) {
        return jsonResponse({ error: "Room aliases not configured" }, {
          status: 503,
          headers: corsHeaders,
        });
      }

      const body = await request.json() as RoomAliasRequest;
      const alias = normalizeRoomAlias(body.alias || "");
      const roomId = body.roomId || "";

      if (!ROOM_ALIAS_PATTERN.test(alias)) {
        return jsonResponse({ error: "Invalid room alias" }, {
          status: 400,
          headers: corsHeaders,
        });
      }

      if (!JAZZ_ROOM_ID_PATTERN.test(roomId)) {
        return jsonResponse({ error: "Invalid room ID" }, {
          status: 400,
          headers: corsHeaders,
        });
      }

      const key = `alias:${alias}`;
      const existingRecord = await env.ROOM_ALIASES.get<RoomAliasRecord>(key, "json");
      if (existingRecord && existingRecord.roomId !== roomId) {
        return jsonResponse({ error: "Room alias already exists" }, {
          status: 409,
          headers: corsHeaders,
        });
      }

      await env.ROOM_ALIASES.put(key, JSON.stringify({ roomId, createdAt: Date.now() }));

      return jsonResponse({ alias, roomId }, { headers: corsHeaders });
    }

    // Push notification trigger endpoint
    if (url.pathname === "/trigger-push" && request.method === "POST") {
      // Validate VAPID keys are configured
      if (!env.VAPID_PUBLIC_KEY || !env.VAPID_PRIVATE_KEY) {
        return jsonResponse({ error: "VAPID keys not configured" }, {
          status: 500,
          headers: corsHeaders,
        });
      }

      try {
        const body = await request.json() as TriggerPushRequest;

        // Validate request
        if (!body.subscriptions || !Array.isArray(body.subscriptions)) {
          return jsonResponse({ error: "subscriptions array required" }, {
            status: 400,
            headers: corsHeaders,
          });
        }

        if (!body.message || !body.message.title) {
          return jsonResponse({ error: "message with title required" }, {
            status: 400,
            headers: corsHeaders,
          });
        }

        // Filter out invalid subscriptions
        const validSubscriptions = body.subscriptions.filter(
          (sub) => sub.endpoint && sub.keys?.p256dh && sub.keys?.auth
        );

        if (validSubscriptions.length === 0) {
          return jsonResponse(
            { success: true, message: "No valid subscriptions to notify" },
            { headers: corsHeaders }
          );
        }

        // Send push notifications
        const result = await sendPushToAll(
          validSubscriptions,
          body.message,
          env.VAPID_PUBLIC_KEY,
          env.VAPID_PRIVATE_KEY
        );

        return jsonResponse(
          {
            success: true,
            sent: result.successCount,
            failed: result.failureCount,
            expiredEndpoints: result.expiredSubscriptions,
          },
          { headers: corsHeaders }
        );
      } catch (error) {
        const errorMessage = error instanceof Error ? error.message : "Unknown error";
        console.error("Trigger push error:", errorMessage);

        return jsonResponse({ error: errorMessage }, {
          status: 500,
          headers: corsHeaders,
        });
      }
    }

    // Default response
    return new Response("Solo Push Worker", {
      headers: { "Content-Type": "text/plain", ...corsHeaders },
    });
  },
};
