"use client";

import { wordlist } from "@scure/bip39/wordlists/english.js";

const ROOM_ALIAS_WORD_COUNT = 4;
const ROOM_ALIAS_PATTERN = /^[a-z]+(?:_[a-z]+){2,7}$/;
const JAZZ_ROOM_ID_PATTERN = /^co_z[A-Za-z0-9]+$/;
const PUSH_WORKER_URL = process.env.NEXT_PUBLIC_PUSH_WORKER_URL;

interface RoomAliasResponse {
  alias?: string;
  roomId?: string;
  error?: string;
}

export function isJazzRoomId(value: string): boolean {
  return JAZZ_ROOM_ID_PATTERN.test(value);
}

export function normalizeRoomAlias(value: string): string {
  return value.trim().toLowerCase().replace(/[\s-]+/g, "_");
}

export function isRoomAlias(value: string): boolean {
  return ROOM_ALIAS_PATTERN.test(normalizeRoomAlias(value));
}

export function generateRoomAlias(): string {
  const randomValues = new Uint16Array(ROOM_ALIAS_WORD_COUNT);
  crypto.getRandomValues(randomValues);

  return Array.from(randomValues, (value) => wordlist[value % wordlist.length]).join("_");
}

export async function resolveRoomAlias(alias: string): Promise<string | null> {
  if (!PUSH_WORKER_URL) {
    console.warn("[RoomAlias] Worker URL not configured");
    return null;
  }

  const normalizedAlias = normalizeRoomAlias(alias);
  const response = await fetch(`${PUSH_WORKER_URL}/room-alias/${encodeURIComponent(normalizedAlias)}`);

  if (response.status === 404) {
    return null;
  }

  const result = await response.json() as RoomAliasResponse;

  if (!response.ok || !result.roomId) {
    throw new Error(result.error || "Could not resolve room alias");
  }

  return result.roomId;
}

export async function reserveRoomAlias(alias: string, roomId: string): Promise<boolean> {
  if (!PUSH_WORKER_URL) {
    console.warn("[RoomAlias] Worker URL not configured");
    return false;
  }

  const normalizedAlias = normalizeRoomAlias(alias);
  const response = await fetch(`${PUSH_WORKER_URL}/room-alias`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ alias: normalizedAlias, roomId }),
  });

  if (response.status === 409) {
    return false;
  }

  const result = await response.json() as RoomAliasResponse;

  if (!response.ok) {
    throw new Error(result.error || "Could not reserve room alias");
  }

  return true;
}

export async function reserveGeneratedRoomAlias(roomId: string): Promise<string | null> {
  try {
    for (let attempt = 0; attempt < 5; attempt++) {
      const alias = generateRoomAlias();
      if (await reserveRoomAlias(alias, roomId)) {
        return alias;
      }
    }
  } catch (error) {
    console.warn("[RoomAlias] Could not reserve generated alias:", error);
  }

  return null;
}
