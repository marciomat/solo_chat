import { deleteDatabase } from "@/lib/room/cleanup";

export interface StoredRoom {
  roomId: string;
  seed: string;
}

const ROOM_KEY = "solo-room-v1";
const NEW_SEED_KEY = "solo-new-seed-v1";

export function getStoredRoom(): StoredRoom | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = localStorage.getItem(ROOM_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<StoredRoom>;
    if (typeof parsed.roomId !== "string" || typeof parsed.seed !== "string") return null;
    return { roomId: parsed.roomId, seed: parsed.seed };
  } catch {
    return null;
  }
}

export function setStoredRoom(room: StoredRoom): void {
  localStorage.setItem(ROOM_KEY, JSON.stringify(room));
}

export function clearStoredRoom(): void {
  localStorage.removeItem(ROOM_KEY);
}

export function markNewSeed(): void {
  localStorage.setItem(NEW_SEED_KEY, "1");
}

export function isNewSeedPending(): boolean {
  return localStorage.getItem(NEW_SEED_KEY) === "1";
}

export function clearNewSeed(): void {
  localStorage.removeItem(NEW_SEED_KEY);
}

export function clearJazzLocalStorage(): void {
  if (typeof window === "undefined") return;
  const keys: string[] = [];
  for (let i = 0; i < localStorage.length; i += 1) {
    const key = localStorage.key(i);
    if (key && key.startsWith("jazz-")) keys.push(key);
  }
  for (const key of keys) localStorage.removeItem(key);
}

const LOCAL_ROOM_KEYS = ["solo-room-v1", "solo-outbox-v1", "solo-new-seed-v1"];

/**
 * Remove all room/chat data stored on this device without touching the room on the server.
 * Keeps the random install-level device id and app preferences.
 */
export function clearLocalRoomData(): void {
  if (typeof window === "undefined") return;
  for (const key of LOCAL_ROOM_KEYS) localStorage.removeItem(key);
  clearJazzLocalStorage();
}

export async function clearAllIndexedDbDatabases(): Promise<void> {
  if (typeof indexedDB === "undefined") return;
  let names: string[] = [];
  try {
    names = (await indexedDB.databases())
      .map((database) => database.name)
      .filter((name): name is string => Boolean(name));
  } catch {
    return;
  }
  await Promise.all(names.map((name) => deleteDatabase(name)));
}
