const CLEANUP_FLAG = "solo-classic-cleanup-v1";
const LEGACY_KEY_PREFIXES = ["solo-chat-"];
const LEGACY_EXACT_KEYS = [
  "solo-username",
  "solo-notifications-enabled",
  "solo-new-message",
  "solo-notification",
];
const LEGACY_DB_NAMES = ["jazz-storage", "cojson"];
const LEGACY_CACHE_NAMES = [
  "pages-cache",
  "js-chunks-cache",
  "assets-cache",
  "static-cache",
];

export function deleteDatabase(name: string): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      resolve(ok);
    };
    let request: IDBOpenDBRequest;
    try {
      request = indexedDB.deleteDatabase(name);
    } catch {
      finish(false);
      return;
    }
    const timer = setTimeout(() => finish(false), 2000);
    request.onsuccess = () => {
      clearTimeout(timer);
      finish(true);
    };
    request.onerror = () => {
      clearTimeout(timer);
      finish(false);
    };
    request.onblocked = () => {
      clearTimeout(timer);
      finish(false);
    };
  });
}

/**
 * One-time cleanup of Classic Jazz app data on the same origin during cutover.
 * Only removes known Classic keys/databases/caches; new-format data is preserved.
 */
export async function cleanupLegacyClassicData(): Promise<void> {
  if (typeof window === "undefined") return;
  try {
    if (localStorage.getItem(CLEANUP_FLAG) === "1") return;

    const keysToRemove: string[] = [];
    for (let i = 0; i < localStorage.length; i += 1) {
      const key = localStorage.key(i);
      if (!key) continue;
      if (
        LEGACY_EXACT_KEYS.includes(key) ||
        LEGACY_KEY_PREFIXES.some((prefix) => key.startsWith(prefix))
      ) {
        keysToRemove.push(key);
      }
    }
    for (const key of keysToRemove) localStorage.removeItem(key);

    let dbCleanupOk = true;
    if (typeof indexedDB !== "undefined") {
      const results = await Promise.all(LEGACY_DB_NAMES.map((name) => deleteDatabase(name)));
      dbCleanupOk = results.every(Boolean);
    }

    if (typeof caches !== "undefined") {
      await Promise.all(LEGACY_CACHE_NAMES.map((name) => caches.delete(name)));
    }

    if (dbCleanupOk) localStorage.setItem(CLEANUP_FLAG, "1");
  } catch {
    // Cleanup must never block app startup; retry on the next load.
  }
}
