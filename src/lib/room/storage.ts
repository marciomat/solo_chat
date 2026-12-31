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
