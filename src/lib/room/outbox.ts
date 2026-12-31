export type OutboxOp =
  | {
      id: string;
      type: "delete-message";
      roomId: string;
      messageId: string;
      queuedAt: number;
    }
  | {
      id: string;
      type: "delete-image";
      roomId: string;
      messageId: string;
      queuedAt: number;
    }
  | {
      id: string;
      type: "delete-all";
      roomId: string;
      queuedAt: number;
    };

export interface FlushOutboxResult {
  changed: boolean;
  deleteAllCompleted: string[];
  blockedByAuth: boolean;
}

const OUTBOX_KEY = "solo-outbox-v1";

function readOutbox(): OutboxOp[] {
  if (typeof window === "undefined") return [];
  try {
    const raw = localStorage.getItem(OUTBOX_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is OutboxOp => {
      if (!item || typeof item !== "object") return false;
      const candidate = item as Partial<OutboxOp>;
      if (candidate.type === "delete-all") {
        return (
          typeof candidate.id === "string" &&
          typeof candidate.roomId === "string" &&
          typeof candidate.queuedAt === "number"
        );
      }
      if (candidate.type === "delete-message" || candidate.type === "delete-image") {
        return (
          typeof candidate.id === "string" &&
          typeof candidate.roomId === "string" &&
          typeof candidate.messageId === "string" &&
          typeof candidate.queuedAt === "number"
        );
      }
      return false;
    });
  } catch {
    return [];
  }
}

function writeOutbox(ops: OutboxOp[]): void {
  if (typeof window === "undefined") return;
  localStorage.setItem(OUTBOX_KEY, JSON.stringify(ops));
}

export function getOutbox(): OutboxOp[] {
  return readOutbox();
}

export function getPendingDeletedMessageIds(roomId: string): Set<string> {
  return new Set(
    readOutbox()
      .filter((op): op is Extract<OutboxOp, { type: "delete-message" }> => op.type === "delete-message" && op.roomId === roomId)
      .map((op) => op.messageId),
  );
}

export function hasPendingDeleteAll(roomId: string): boolean {
  return readOutbox().some((op) => op.type === "delete-all" && op.roomId === roomId);
}

export function hasPendingOutboxForRoom(roomId: string): boolean {
  return readOutbox().some((op) => op.roomId === roomId && op.type !== "delete-image");
}

export function queueDeleteMessage(roomId: string, messageId: string): void {
  let ops = readOutbox();
  if (ops.some((op) => op.type === "delete-all" && op.roomId === roomId)) return;
  // Deleting the message also deletes its image server-side, so drop a redundant image cleanup.
  const imageId = `delete-image:${roomId}:${messageId}`;
  ops = ops.filter((op) => op.id !== imageId);
  const id = `delete-message:${roomId}:${messageId}`;
  if (!ops.some((op) => op.id === id)) {
    ops.push({ id, type: "delete-message", roomId, messageId, queuedAt: Date.now() });
  }
  writeOutbox(ops);
}

export function queueDeleteImage(roomId: string, messageId: string): void {
  const ops = readOutbox();
  if (ops.some((op) => op.type === "delete-all" && op.roomId === roomId)) return;
  const id = `delete-image:${roomId}:${messageId}`;
  if (ops.some((op) => op.id === id)) return;
  ops.push({ id, type: "delete-image", roomId, messageId, queuedAt: Date.now() });
  writeOutbox(ops);
}

export function queueDeleteAll(roomId: string): void {
  const ops = readOutbox().filter((op) => op.roomId !== roomId);
  const id = `delete-all:${roomId}`;
  ops.push({ id, type: "delete-all", roomId, queuedAt: Date.now() });
  writeOutbox(ops);
}

export function removeOutboxOp(id: string): void {
  const ops = readOutbox().filter((op) => op.id !== id);
  writeOutbox(ops);
}

export function clearRoomOutbox(roomId: string): void {
  writeOutbox(readOutbox().filter((op) => op.roomId !== roomId));
}

let activeFlush: Promise<FlushOutboxResult> | null = null;

async function runFlush(): Promise<FlushOutboxResult> {
  const result: FlushOutboxResult = {
    changed: false,
    deleteAllCompleted: [],
    blockedByAuth: false,
  };
  if (typeof navigator !== "undefined" && !navigator.onLine) return result;

  const ops = readOutbox();
  for (const op of ops) {
    try {
      const url =
        op.type === "delete-all"
          ? `/api/rooms/${op.roomId}/messages`
          : op.type === "delete-image"
            ? `/api/rooms/${op.roomId}/messages/${op.messageId}/image`
            : `/api/rooms/${op.roomId}/messages/${op.messageId}`;
      const response = await fetch(url, { method: "DELETE", credentials: "include" });
      if (response.ok || response.status === 404) {
        removeOutboxOp(op.id);
        result.changed = true;
        if (op.type === "delete-all") result.deleteAllCompleted.push(op.roomId);
        continue;
      }
      if (response.status === 401 || response.status === 403) {
        result.blockedByAuth = true;
        break;
      }
      if (response.status === 429 || response.status >= 500) {
        break;
      }
      // Other 4xx responses are permanent failures for this op; drop it rather than retry forever.
      removeOutboxOp(op.id);
      result.changed = true;
    } catch {
      // Network failure: keep the op queued and retry on the next online event/interval.
      break;
    }
  }
  return result;
}

export function flushOutbox(): Promise<FlushOutboxResult> {
  if (activeFlush) return activeFlush;
  activeFlush = runFlush().finally(() => {
    activeFlush = null;
  });
  return activeFlush;
}
