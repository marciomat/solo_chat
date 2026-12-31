import { base64UrlToBytes, bytesToBase64Url, deriveSeedKeys, keysFromEntropy } from "@/lib/crypto/seed";

export interface RoomResponse {
  roomId: string;
}

async function postJson<T>(url: string, body: unknown): Promise<T> {
  const response = await fetch(url, {
    method: "POST",
    credentials: "include",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const data = (await response.json().catch(() => ({}))) as T & { error?: string };
  if (!response.ok) throw new Error(data.error ?? `Request failed (${response.status})`);
  return data;
}

export async function createRoomFromSeed(seed: string): Promise<RoomResponse> {
  const keys = deriveSeedKeys(seed);
  return postJson<RoomResponse>("/api/rooms", {
    seedLookup: keys.seedLookup,
    authToken: keys.roomAuthToken,
  });
}

export async function joinRoomBySeed(seed: string): Promise<RoomResponse> {
  const keys = deriveSeedKeys(seed);
  return postJson<RoomResponse>("/api/rooms/join", {
    seedLookup: keys.seedLookup,
    authToken: keys.roomAuthToken,
  });
}

export async function joinRoomByInvite(roomId: string, entropy: Uint8Array): Promise<RoomResponse> {
  const keys = keysFromEntropy(entropy);
  return postJson<RoomResponse>(`/api/rooms/${roomId}/join`, {
    authToken: keys.roomAuthToken,
  });
}

export interface InviteLinkData {
  roomId: string;
  entropy: Uint8Array;
}

export function parseInviteLink(input: string): InviteLinkData | null {
  try {
    const url = new URL(input.trim(), typeof window !== "undefined" ? window.location.origin : "https://solo.local");
    const hash = url.hash.startsWith("#") ? url.hash.slice(1) : url.hash;
    const params = new URLSearchParams(hash);
    if (params.get("v") !== "1") return null;
    const roomId = params.get("r");
    const k = params.get("k");
    if (!roomId || !/^[0-9a-f-]{36}$/i.test(roomId) || !k) return null;
    const entropy = base64UrlToBytes(k);
    if (!entropy || entropy.length !== 16) return null;
    return { roomId, entropy };
  } catch {
    return null;
  }
}

export function buildInviteLink(roomId: string, entropy: Uint8Array): string {
  const origin = typeof window !== "undefined" ? window.location.origin : "";
  return `${origin}/chat#v=1&r=${roomId}&k=${bytesToBase64Url(entropy)}`;
}

export function parseInviteFromLocation(): InviteLinkData | null {
  if (typeof window === "undefined" || !window.location.hash) return null;
  return parseInviteLink(window.location.href);
}

export function scrubInviteHash(): void {
  if (typeof window === "undefined") return;
  if (window.location.hash) {
    window.history.replaceState(null, "", `${window.location.pathname}${window.location.search}`);
  }
}

export async function logoutSession(): Promise<void> {
  try {
    await fetch("/api/session/logout", {
      method: "POST",
      credentials: "include",
    });
  } catch {
    // Sign-out should still clear the client session if the server is unreachable.
  }
}
