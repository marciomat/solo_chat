"use client";

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useAll, useDb, useJazzSession } from "jazz-tools/react";
import { ImagePlus, LogOut, X } from "lucide-react";
import { toast } from "sonner";
import { app } from "../../../jazz.generated";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { ThemeToggle } from "@/components/layout/ThemeToggle";
import { SeedPanel } from "@/components/chat/SeedPanel";
import { MessageImage } from "@/components/chat/MessageImage";
import { LongPressWrapper, type MessageAnchorRect } from "@/components/chat/LongPressWrapper";
import { decryptText, encryptImage, encryptText, toArrayBuffer } from "@/lib/crypto/message";
import { deriveEncryptionKey, deriveImageKey, entropyFromSeed } from "@/lib/crypto/seed";
import { processImageFile } from "@/lib/images/process";
import { getOrCreateDeviceId } from "@/lib/utils/device-id";
import { generateSeed } from "@/lib/seed/generate";
import { createRoomFromSeed, logoutSession } from "@/lib/room/api";
import {
  flushOutbox,
  getPendingDeletedMessageIds,
  hasPendingDeleteAll,
  hasPendingOutboxForRoom,
  queueDeleteAll,
  queueDeleteImage,
  queueDeleteMessage,
  type FlushOutboxResult,
} from "@/lib/room/outbox";
import {
  clearAllIndexedDbDatabases,
  clearJazzLocalStorage,
  clearLocalRoomData,
  getStoredRoom,
  isNewSeedPending,
  markNewSeed,
  setStoredRoom as saveStoredRoom,
  type StoredRoom,
} from "@/lib/room/storage";

function pruneRecord<T>(record: Record<string, T>, keep: Set<string>): Record<string, T> {
  let changed = false;
  const next: Record<string, T> = {};
  for (const [id, value] of Object.entries(record)) {
    if (keep.has(id)) next[id] = value;
    else changed = true;
  }
  return changed ? next : record;
}

export function ChatScreen() {
  const session = useJazzSession();
  const db = useDb();
  const roomId = session.user?.identity.subject ?? "";
  const [storedRoom, setStoredRoom] = useState<StoredRoom | null>(null);
  const [deviceId, setDeviceId] = useState("");
  const [keyBytes, setKeyBytes] = useState<Uint8Array | null>(null);
  const [text, setText] = useState("");
  const [error, setError] = useState("");
  const [showSeed, setShowSeed] = useState(false);
  const [newSeed, setNewSeed] = useState(false);
  const [decrypted, setDecrypted] = useState<Record<string, string>>({});
  const [delivered, setDelivered] = useState<Record<string, boolean>>({});
  const [busyDelete, setBusyDelete] = useState(false);
  const [creatingNew, setCreatingNew] = useState(false);
  const [signingOut, setSigningOut] = useState(false);
  const [pendingDeletedIds, setPendingDeletedIds] = useState<Set<string>>(() => new Set());
  const [pendingDeleteAll, setPendingDeleteAll] = useState(false);
  const [locallyDeletedIds, setLocallyDeletedIds] = useState<Set<string>>(() => new Set());
  const [pendingImage, setPendingImage] = useState<{
    blob: Blob;
    width: number;
    height: number;
    previewUrl: string;
  } | null>(null);
  const [processingImage, setProcessingImage] = useState(false);
  const [imageBlobs, setImageBlobs] = useState<Record<string, Blob>>({});
  const [actionMessageId, setActionMessageId] = useState<string | null>(null);
  const [actionAnchor, setActionAnchor] = useState<MessageAnchorRect | null>(null);
  const [menuPosition, setMenuPosition] = useState<{ left: number; top: number } | null>(null);
  const [deleteConfirmId, setDeleteConfirmId] = useState<string | null>(null);
  const [deleteAnchor, setDeleteAnchor] = useState<MessageAnchorRect | null>(null);
  const [deleteMenuPosition, setDeleteMenuPosition] = useState<{ left: number; top: number } | null>(null);
  const actionMenuRef = useRef<HTMLDivElement | null>(null);
  const deletePopoverRef = useRef<HTMLDivElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const markingRef = useRef<Set<string>>(new Set());

  useEffect(() => {
    setStoredRoom(getStoredRoom());
    setDeviceId(getOrCreateDeviceId());
    setNewSeed(isNewSeedPending());
    setShowSeed(isNewSeedPending());
  }, []);

  useEffect(() => {
    if (!storedRoom || !roomId) return;
    try {
      setKeyBytes(deriveEncryptionKey(entropyFromSeed(storedRoom.seed), roomId));
    } catch {
      setKeyBytes(null);
    }
  }, [storedRoom, roomId]);

  const imageKeyBytes = useMemo(() => {
    if (!keyBytes) return null;
    try {
      return deriveImageKey(keyBytes);
    } catch {
      return null;
    }
  }, [keyBytes]);

  useEffect(() => {
    const previewUrl = pendingImage?.previewUrl;
    return () => {
      if (previewUrl) URL.revokeObjectURL(previewUrl);
    };
  }, [pendingImage?.previewUrl]);

  const handleImageReady = useCallback((messageId: string, pngBlob: Blob) => {
    setImageBlobs((prev) => (prev[messageId] === pngBlob ? prev : { ...prev, [messageId]: pngBlob }));
  }, []);

  const openActionMenu = useCallback((messageId: string, rect: MessageAnchorRect) => {
    setActionMessageId(messageId);
    setActionAnchor(rect);
  }, []);

  const closeActionMenu = useCallback(() => {
    setActionMessageId(null);
    setActionAnchor(null);
  }, []);

  const openDeleteConfirm = useCallback((messageId: string, rect: MessageAnchorRect) => {
    setDeleteConfirmId(messageId);
    setDeleteAnchor(rect);
  }, []);

  const closeDeleteConfirm = useCallback(() => {
    setDeleteConfirmId(null);
    setDeleteAnchor(null);
  }, []);

  const handleImageFile = useCallback(async (file: File | Blob) => {
    if (!file.type.startsWith("image/")) {
      setError("Only images can be sent");
      return;
    }
    setError("");
    setProcessingImage(true);
    try {
      const processed = await processImageFile(file);
      const previewUrl = URL.createObjectURL(processed.blob);
      setPendingImage({
        blob: processed.blob,
        width: processed.width,
        height: processed.height,
        previewUrl,
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not process image");
    } finally {
      setProcessingImage(false);
    }
  }, []);

  useEffect(() => {
    const onPaste = (event: ClipboardEvent) => {
      const items = event.clipboardData?.items;
      if (!items) return;
      for (const item of Array.from(items)) {
        if (item.kind === "file" && item.type.startsWith("image/")) {
          const file = item.getAsFile();
          if (file) {
            event.preventDefault();
            void handleImageFile(file);
            break;
          }
        }
      }
    };
    window.addEventListener("paste", onPaste);
    return () => window.removeEventListener("paste", onPaste);
  }, [handleImageFile]);

  const messagesResult = useAll(roomId ? app.messages.where({ roomId }) : undefined);
  const roomsResult = useAll(roomId ? app.rooms.where({ roomId }) : undefined);
  const receiptsResult = useAll(roomId ? app.readReceipts.where({ roomId }) : undefined);

  const currentEpoch = roomsResult.data?.[0]?.deleteEpoch ?? 0;
  const allMessages = useMemo(() => {
    return (messagesResult.data ?? [])
      .filter((message) => message.epoch === currentEpoch)
      .sort((a, b) => a.timestamp.getTime() - b.timestamp.getTime());
  }, [messagesResult.data, currentEpoch]);
  const messages = useMemo(() => {
    if (pendingDeleteAll) return [];
    return allMessages.filter(
      (message) => !pendingDeletedIds.has(message.id) && !locallyDeletedIds.has(message.id),
    );
  }, [allMessages, pendingDeleteAll, pendingDeletedIds, locallyDeletedIds]);
  const receipts = receiptsResult.data ?? [];

  const refreshOutboxState = useCallback(() => {
    if (!roomId) {
      setPendingDeletedIds(new Set());
      setPendingDeleteAll(false);
      return;
    }
    setPendingDeletedIds(getPendingDeletedMessageIds(roomId));
    setPendingDeleteAll(hasPendingDeleteAll(roomId));
  }, [roomId]);

  const resetAfterDeleteAll = useCallback(async () => {
    try {
      await db.deleteClientStorage();
    } catch {
      // Sync will still remove erased rows if local storage reset is unavailable.
    }
    window.location.reload();
  }, [db]);

  const flushOutboxNow = useCallback(async (): Promise<FlushOutboxResult> => {
    const result = await flushOutbox();
    if (result.deleteAllCompleted.includes(roomId)) {
      // Keep the UI in the pending/disabled state until the reload completes so a send
      // cannot race with the local store reset.
      await resetAfterDeleteAll();
      return result;
    }
    refreshOutboxState();
    return result;
  }, [refreshOutboxState, resetAfterDeleteAll, roomId]);

  const rollbackImageUpload = useCallback(
    async (messageId: string) => {
      try {
        const response = await fetch(`/api/rooms/${roomId}/messages/${messageId}/image`, {
          method: "DELETE",
          credentials: "include",
          keepalive: true,
        });
        if (response.ok || response.status === 404 || response.status === 403) return;
      } catch {
        // Network failure: persist the cleanup so the outbox retries it when online.
      }
      queueDeleteImage(roomId, messageId);
      refreshOutboxState();
    },
    [refreshOutboxState, roomId],
  );

  useEffect(() => {
    refreshOutboxState();
  }, [refreshOutboxState]);

  useEffect(() => {
    if (!roomId) return;
    let cancelled = false;
    const run = async () => {
      if (cancelled || (typeof navigator !== "undefined" && !navigator.onLine)) return;
      await flushOutboxNow();
      if (!cancelled) refreshOutboxState();
    };
    void run();
    const interval = window.setInterval(() => {
      void run();
    }, 5000);
    window.addEventListener("online", run);
    return () => {
      cancelled = true;
      window.clearInterval(interval);
      window.removeEventListener("online", run);
    };
  }, [roomId, flushOutboxNow, refreshOutboxState]);

  useEffect(() => {
    const activeIds = new Set(allMessages.map((message) => message.id));
    setDecrypted((prev) => pruneRecord(prev, activeIds));
    setImageBlobs((prev) => pruneRecord(prev, activeIds));
    for (const id of markingRef.current) {
      if (!activeIds.has(id)) markingRef.current.delete(id);
    }
  }, [allMessages]);

  useEffect(() => {
    const rows = messagesResult.data;
    if (!rows || locallyDeletedIds.size === 0) return;
    const existing = new Set(rows.map((message) => message.id));
    setLocallyDeletedIds((prev) => {
      let changed = false;
      const next = new Set(prev);
      for (const id of prev) {
        if (!existing.has(id)) {
          next.delete(id);
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, [messagesResult.data, locallyDeletedIds]);

  useEffect(() => {
    if (!keyBytes) return;
    let cancelled = false;
    const run = async () => {
      for (const message of messages) {
        if (decrypted[message.id] !== undefined) continue;
        try {
          const plaintext = await decryptText(keyBytes, message.ciphertext, message.nonce, {
            roomId: message.roomId,
            messageId: message.id,
            epoch: message.epoch,
            senderDeviceId: message.senderDeviceId,
            timestamp: message.timestamp,
          });
          if (!cancelled) {
            setDecrypted((prev) => ({ ...prev, [message.id]: plaintext.text }));
          }
        } catch {
          if (!cancelled) {
            setDecrypted((prev) => ({ ...prev, [message.id]: "[Unable to decrypt]" }));
          }
        }
      }
    };
    void run();
    return () => {
      cancelled = true;
    };
  }, [messages, keyBytes, decrypted]);

  useEffect(() => {
    if (!deviceId || !keyBytes) return;
    const unread = messages.filter((message) => {
      if (message.senderDeviceId === deviceId) return false;
      const already = receipts.some(
        (receipt) => receipt.messageId === message.id && receipt.deviceId === deviceId,
      );
      return !already && !markingRef.current.has(message.id);
    });
    if (unread.length === 0) return;
    for (const message of unread) {
      markingRef.current.add(message.id);
      db.insert(app.readReceipts, {
        roomId,
        epoch: message.epoch,
        messageId: message.id,
        deviceId,
        readAt: new Date(),
      });
    }
  }, [messages, receipts, deviceId, keyBytes, roomId, db]);

  const handleSend = async () => {
    const value = text.trim();
    const image = pendingImage;
    if (
      (!value && !image) ||
      !keyBytes ||
      !imageKeyBytes ||
      !deviceId ||
      !roomId ||
      processingImage ||
      busyDelete ||
      pendingDeleteAll
    ) {
      return;
    }
    setError("");
    const messageId = crypto.randomUUID();
    const timestamp = new Date();
    let imageUploadAttempted = false;
    try {
      let imageNonce: Uint8Array | undefined;
      if (image) {
        const imageBytes = new Uint8Array(await image.blob.arrayBuffer());
        const encryptedImage = await encryptImage(imageKeyBytes, imageBytes, {
          roomId,
          messageId,
          epoch: currentEpoch,
          senderDeviceId: deviceId,
          timestamp,
        });
        imageUploadAttempted = true;
        const response = await fetch(
          `/api/rooms/${roomId}/messages/${messageId}/image?epoch=${currentEpoch}`,
          {
            method: "PUT",
            credentials: "include",
            headers: { "content-type": "application/octet-stream" },
            body: toArrayBuffer(encryptedImage.ciphertext),
          },
        );
        if (!response.ok) {
          const data = (await response.json().catch(() => ({}))) as { error?: string };
          if (data.error === "stale_epoch") {
            throw new Error("The chat was cleared. Your draft was not sent.");
          }
          throw new Error(data.error ?? "Could not upload image");
        }
        imageNonce = encryptedImage.nonce;
      }

      const { ciphertext, nonce } = await encryptText(
        keyBytes,
        { v: 1, text: value },
        { roomId, messageId, epoch: currentEpoch, senderDeviceId: deviceId, timestamp },
      );
      const write = db.upsert(app.messages, messageId, {
        roomId,
        epoch: currentEpoch,
        ciphertext,
        nonce,
        senderDeviceId: deviceId,
        timestamp,
        ...(image && imageNonce
          ? { imageNonce, imageWidth: image.width, imageHeight: image.height }
          : {}),
      });
      setText("");
      setPendingImage(null);
      void write
        .wait({ tier: "global" })
        .then(() => setDelivered((prev) => ({ ...prev, [messageId]: true })))
        .catch((err) => {
          setError(err instanceof Error ? err.message : "Message failed to sync");
          if (imageUploadAttempted) void rollbackImageUpload(messageId);
        });
    } catch (err) {
      if (imageUploadAttempted) void rollbackImageUpload(messageId);
      setError(err instanceof Error ? err.message : "Could not send message");
    }
  };

  const handleDeleteOne = async (messageId: string) => {
    setError("");
    setLocallyDeletedIds((prev) => {
      if (prev.has(messageId)) return prev;
      const next = new Set(prev);
      next.add(messageId);
      return next;
    });
    queueDeleteMessage(roomId, messageId);
    refreshOutboxState();
    if (actionMessageId === messageId) closeActionMenu();
    if (deleteConfirmId === messageId) closeDeleteConfirm();
    setImageBlobs((prev) => {
      if (!(messageId in prev)) return prev;
      const next = { ...prev };
      delete next[messageId];
      return next;
    });

    const result = await flushOutboxNow();
    if (result.blockedByAuth) {
      setError("Your session expired. Sign out and re-enter your seed to finish deleting messages.");
    } else if (
      typeof navigator !== "undefined" &&
      !navigator.onLine &&
      !result.deleteAllCompleted.includes(roomId)
    ) {
      toast.info("Message will be deleted when you're back online");
    }
  };

  const actionMessage = actionMessageId
    ? messages.find((message) => message.id === actionMessageId) ?? null
    : null;
  const deleteConfirmMessage = deleteConfirmId
    ? messages.find((message) => message.id === deleteConfirmId) ?? null
    : null;
  const actionText = actionMessage ? decrypted[actionMessage.id] : undefined;
  const actionHasText = Boolean(actionText && actionText !== "[Unable to decrypt]");
  const actionHasImage = Boolean(actionMessage?.imageNonce);
  const actionImageReady = Boolean(actionMessage && imageBlobs[actionMessage.id]);

  useLayoutEffect(() => {
    if (!actionMessageId || !actionAnchor || !actionMenuRef.current) {
      setMenuPosition(null);
      return;
    }
    const menuRect = actionMenuRef.current.getBoundingClientRect();
    const margin = 8;
    const gap = 8;
    const viewportWidth = window.innerWidth;
    const viewportHeight = window.innerHeight;
    const anchorRect = actionAnchor;

    const spaceBelow = viewportHeight - anchorRect.bottom - gap;
    const spaceAbove = anchorRect.top - gap;
    let top: number;
    if (spaceBelow >= menuRect.height + margin || spaceBelow >= spaceAbove) {
      top = Math.min(anchorRect.bottom + gap, viewportHeight - menuRect.height - margin);
    } else {
      top = Math.max(margin, anchorRect.top - gap - menuRect.height);
    }

    let left: number;
    if (anchorRect.left + anchorRect.width / 2 > viewportWidth / 2) {
      left = anchorRect.right - menuRect.width;
    } else {
      left = anchorRect.left;
    }
    left = Math.max(margin, Math.min(left, viewportWidth - menuRect.width - margin));
    top = Math.max(margin, Math.min(top, viewportHeight - menuRect.height - margin));

    setMenuPosition({ left, top });
  }, [actionMessageId, actionAnchor, actionHasText, actionHasImage, actionImageReady]);

  useLayoutEffect(() => {
    if (!deleteConfirmId || !deleteAnchor || !deletePopoverRef.current) {
      setDeleteMenuPosition(null);
      return;
    }
    const menuRect = deletePopoverRef.current.getBoundingClientRect();
    const margin = 8;
    const gap = 6;
    const viewportWidth = window.innerWidth;
    const viewportHeight = window.innerHeight;
    const anchorRect = deleteAnchor;

    const spaceBelow = viewportHeight - anchorRect.bottom - gap;
    const spaceAbove = anchorRect.top - gap;
    let top: number;
    if (spaceBelow >= menuRect.height + margin || spaceBelow >= spaceAbove) {
      top = Math.min(anchorRect.bottom + gap, viewportHeight - menuRect.height - margin);
    } else {
      top = Math.max(margin, anchorRect.top - gap - menuRect.height);
    }

    let left: number;
    if (anchorRect.left + anchorRect.width / 2 > viewportWidth / 2) {
      left = anchorRect.right - menuRect.width;
    } else {
      left = anchorRect.left;
    }
    left = Math.max(margin, Math.min(left, viewportWidth - menuRect.width - margin));
    top = Math.max(margin, Math.min(top, viewportHeight - menuRect.height - margin));

    setDeleteMenuPosition({ left, top });
  }, [deleteConfirmId, deleteAnchor]);

  const handleCopyText = async () => {
    if (!actionMessage || !actionText) return;
    try {
      await navigator.clipboard.writeText(actionText);
      toast.success("Text copied");
      closeActionMenu();
    } catch {
      toast.error("Could not copy text");
    }
  };

  const handleCopyImage = async () => {
    if (!actionMessage) return;
    const blob = imageBlobs[actionMessage.id];
    if (!blob) {
      toast.error("Image is still loading");
      return;
    }
    try {
      if (!navigator.clipboard || typeof ClipboardItem === "undefined") {
        throw new Error("Image clipboard is not supported in this browser");
      }
      await navigator.clipboard.write([new ClipboardItem({ "image/png": blob })]);
      toast.success("Image copied");
      closeActionMenu();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Could not copy image");
    }
  };

  const handleDeleteAll = async () => {
    if (!window.confirm("Delete all messages and images from this chat? The room and seed stay usable.")) {
      return;
    }
    setError("");
    setBusyDelete(true);
    closeActionMenu();
    queueDeleteAll(roomId);
    refreshOutboxState();
    const result = await flushOutboxNow();
    if (result.deleteAllCompleted.includes(roomId)) return;
    setBusyDelete(false);
    if (result.blockedByAuth) {
      setError("Your session expired. Sign out and re-enter your seed to finish deleting messages.");
    } else if (typeof navigator !== "undefined" && !navigator.onLine) {
      toast.info("Chat will be cleared when you're back online");
    } else {
      setError("Could not clear the chat yet. It will retry automatically.");
    }
  };

  const handleNewChat = async () => {
    if (busyDelete || creatingNew || pendingDeleteAll) return;
    if (hasPendingOutboxForRoom(roomId)) {
      setError("Wait for pending deletions to finish before starting a new chat.");
      return;
    }
    const confirmed = window.confirm(
      "Start a new chat? This device will forget the current room and its local messages. Save the current 12-word seed or invite link first if you want to return to it.",
    );
    if (!confirmed) return;
    setError("");
    setCreatingNew(true);
    try {
      const seed = generateSeed();
      const { roomId: newRoomId } = await createRoomFromSeed(seed);
      try {
        await db.deleteClientStorage();
      } catch {
        // The new room uses a fresh local account namespace; continue switching even if reset fails.
      }
      clearJazzLocalStorage();
      saveStoredRoom({ roomId: newRoomId, seed });
      markNewSeed();
      window.location.reload();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not create new chat");
      setCreatingNew(false);
    }
  };

  const handleSignOut = async () => {
    if (signingOut) return;
    const confirmed = window.confirm(
      "Sign out on this device?\n\n" +
        "This deletes all local chat data on this device: your saved seed, cached messages and images, pending actions, and local Jazz database. " +
        "The room and its messages are NOT deleted — other devices with the seed or invite link still have access to them.\n\n" +
        "Make sure you saved your 12-word seed or invite link first if you want to rejoin.",
    );
    if (!confirmed) return;
    setError("");
    setSigningOut(true);
    await logoutSession();
    clearLocalRoomData();
    try {
      await db.deleteClientStorage();
    } catch {
      // Local storage may be unavailable; continue signing out.
    }
    try {
      await session.signOut();
    } catch {
      // Ignore offline sign-out failure after local data is cleared.
    }
    // The signed-out provider may recreate minimal Jazz metadata; remove it too.
    clearLocalRoomData();
    try {
      await clearAllIndexedDbDatabases();
    } catch {
      // Best-effort removal of remaining local databases.
    }
    setStoredRoom(null);
    setSigningOut(false);
  };

  if (!storedRoom) {
    return (
      <div className="min-h-[100dvh] flex items-center justify-center p-4">
        <div className="text-center space-y-3 max-w-sm">
          <h2 className="text-lg font-semibold">Room data missing</h2>
          <p className="text-sm text-muted-foreground">
            This browser is signed in but has no local seed stored. Sign out and enter your seed to
            restore the chat.
          </p>
          <Button onClick={() => void handleSignOut()}>Sign out</Button>
        </div>
      </div>
    );
  }

  return (
    <div className="min-h-[100dvh] flex flex-col">
      <header className="safe-top border-b bg-background/95 backdrop-blur sticky top-0 z-40">
        <div className="flex items-center justify-between h-14 px-4 max-w-2xl mx-auto gap-0.5 sm:gap-2">
          <span className="font-semibold hidden sm:inline">Solo Chat</span>
          <div className="flex items-center gap-0.5 sm:gap-1">
            <Button size="sm" variant="ghost" className="px-2" onClick={() => setShowSeed(true)}>
              Seed
            </Button>
            <Button
              size="sm"
              variant="ghost"
              className="px-2"
              disabled={busyDelete || pendingDeleteAll || creatingNew}
              onClick={() => void handleDeleteAll()}
            >
              Delete all
            </Button>
            <Button
              size="sm"
              variant="ghost"
              className="px-2"
              disabled={busyDelete || pendingDeleteAll || creatingNew || signingOut}
              onClick={() => void handleNewChat()}
            >
              {creatingNew ? "Creating…" : "New chat"}
            </Button>
            <Button
              size="sm"
              variant="ghost"
              aria-label="Sign out"
              title="Sign out"
              className="px-2"
              disabled={busyDelete || pendingDeleteAll || creatingNew || signingOut}
              onClick={() => void handleSignOut()}
            >
              <LogOut className="h-4 w-4" />
              <span className="hidden md:inline">Sign out</span>
            </Button>
            <ThemeToggle />
          </div>
        </div>
      </header>

      <main className="flex-1 overflow-y-auto p-4">
        <div className="max-w-2xl mx-auto space-y-3">
          {messagesResult.isLoading && <p className="text-sm text-muted-foreground">Loading messages…</p>}
          {pendingDeleteAll && !messagesResult.isLoading && (
            <p className="text-sm text-muted-foreground text-center py-10">
              Chat will be cleared when you&apos;re back online.
            </p>
          )}
          {messages.length === 0 && !messagesResult.isLoading && !pendingDeleteAll && (
            <p className="text-sm text-muted-foreground text-center py-10">
              No messages yet. Send one to start the chat.
            </p>
          )}
          {messages.map((message) => {
            const mine = message.senderDeviceId === deviceId;
            const read = receipts.some(
              (receipt) =>
                receipt.messageId === message.id && receipt.deviceId !== message.senderDeviceId,
            );
            const plain = decrypted[message.id];
            const hasImage = Boolean(message.imageNonce);
            const showText = !hasImage || (plain !== undefined && plain !== "");
            return (
              <div key={message.id} className={`flex ${mine ? "justify-end" : "justify-start"}`}>
                <LongPressWrapper
                  className="max-w-[85%] space-y-1"
                  onLongPress={(rect) => openActionMenu(message.id, rect)}
                >
                  {hasImage && keyBytes && (
                    <MessageImage
                      message={message}
                      encryptionKey={keyBytes}
                      roomId={roomId}
                      onImageReady={handleImageReady}
                    />
                  )}
                  {showText && (
                    <div
                      className={`rounded-2xl px-3 py-2 whitespace-pre-wrap break-words ${
                        mine ? "bg-primary text-primary-foreground" : "bg-muted"
                      }`}
                    >
                      {plain ?? "…"}
                    </div>
                  )}
                  <div className={`flex items-center gap-2 text-[11px] text-muted-foreground ${mine ? "justify-end" : ""}`}>
                    {mine && (
                      <span>{read ? "Read" : delivered[message.id] ? "Synced" : "Sending…"}</span>
                    )}
                    <button
                      type="button"
                      className="underline"
                      onClick={(event) => {
                        event.stopPropagation();
                        const rect = event.currentTarget.getBoundingClientRect();
                        openDeleteConfirm(message.id, {
                          left: rect.left,
                          top: rect.top,
                          right: rect.right,
                          bottom: rect.bottom,
                          width: rect.width,
                          height: rect.height,
                        });
                      }}
                    >
                      Delete
                    </button>
                  </div>
                </LongPressWrapper>
              </div>
            );
          })}
        </div>
      </main>

      <footer className="border-t p-3 pb-[max(0.75rem,env(safe-area-inset-bottom))]">
        <div className="max-w-2xl mx-auto space-y-2">
          {error && <p className="text-sm text-destructive break-words">{error}</p>}
          {pendingImage && (
            <div className="flex items-center gap-3 rounded-lg border bg-muted/40 p-2">
              <img
                src={pendingImage.previewUrl}
                alt="Image preview"
                className="h-16 w-16 rounded object-cover"
              />
              <div className="min-w-0 flex-1 text-xs text-muted-foreground">
                <div className="font-medium text-foreground">Image ready to send</div>
                <div>
                  {pendingImage.width}×{pendingImage.height}
                </div>
              </div>
              <Button
                type="button"
                size="icon"
                variant="ghost"
                onClick={() => setPendingImage(null)}
                aria-label="Remove image"
              >
                <X className="h-4 w-4" />
              </Button>
            </div>
          )}
          <div className="flex items-end gap-2">
            <input
              ref={fileInputRef}
              type="file"
              accept="image/*"
              className="hidden"
              onChange={(event) => {
                const file = event.target.files?.[0];
                event.target.value = "";
                if (file) void handleImageFile(file);
              }}
            />
            <Button
              type="button"
              size="icon"
              variant="ghost"
              disabled={processingImage || busyDelete || pendingDeleteAll || creatingNew}
              onClick={() => fileInputRef.current?.click()}
              aria-label="Add image"
            >
              <ImagePlus className="h-5 w-5" />
            </Button>
            <Textarea
              value={text}
              onChange={(event) => setText(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter" && !event.shiftKey) {
                  event.preventDefault();
                  void handleSend();
                }
              }}
              placeholder={
                pendingDeleteAll
                  ? "Clearing when online…"
                  : busyDelete
                    ? "Clearing chat…"
                    : processingImage
                      ? "Processing image…"
                      : "Message"
              }
              rows={1}
              disabled={busyDelete || pendingDeleteAll}
              className="min-h-10 max-h-32 resize-none"
            />
            <Button
              onClick={() => void handleSend()}
              disabled={
                (!text.trim() && !pendingImage) ||
                processingImage ||
                busyDelete ||
                pendingDeleteAll ||
                creatingNew ||
                !keyBytes ||
                !imageKeyBytes ||
                !deviceId ||
                !roomId
              }
            >
              Send
            </Button>
          </div>
        </div>
      </footer>

      {actionMessage && (
        <>
          <div
            className="fixed inset-0 z-[60] bg-black/10"
            onPointerDown={(event) => {
              if (event.target === event.currentTarget) closeActionMenu();
            }}
          />
          <div
            ref={actionMenuRef}
            className="fixed z-[70] w-48 rounded-xl border bg-background p-1 shadow-xl"
            style={
              menuPosition
                ? { left: menuPosition.left, top: menuPosition.top }
                : { left: -9999, top: -9999, visibility: "hidden" }
            }
          >
            <div className="px-2 py-1.5 text-[11px] text-muted-foreground">Message actions</div>
            <div className="space-y-0.5">
              {actionHasText && (
                <button
                  type="button"
                  className="w-full rounded-lg px-2.5 py-2 text-left text-sm hover:bg-muted"
                  onClick={() => void handleCopyText()}
                >
                  Copy text
                </button>
              )}
              {actionMessage.imageNonce && (
                <button
                  type="button"
                  className="w-full rounded-lg px-2.5 py-2 text-left text-sm hover:bg-muted disabled:opacity-50"
                  disabled={!imageBlobs[actionMessage.id]}
                  onClick={() => void handleCopyImage()}
                >
                  {imageBlobs[actionMessage.id] ? "Copy image" : "Preparing image…"}
                </button>
              )}
              <button
                type="button"
                className="w-full rounded-lg px-2.5 py-2 text-left text-sm text-destructive hover:bg-muted"
                onClick={(event) => {
                  const rect = event.currentTarget.getBoundingClientRect();
                  const messageId = actionMessage.id;
                  closeActionMenu();
                  openDeleteConfirm(messageId, {
                    left: rect.left,
                    top: rect.top,
                    right: rect.right,
                    bottom: rect.bottom,
                    width: rect.width,
                    height: rect.height,
                  });
                }}
              >
                Delete message
              </button>
              <button
                type="button"
                className="w-full rounded-lg px-2.5 py-2 text-center text-sm font-medium hover:bg-muted"
                onClick={closeActionMenu}
              >
                Cancel
              </button>
            </div>
          </div>
        </>
      )}

      {deleteConfirmMessage && (
        <>
          <div
            className="fixed inset-0 z-[75] bg-black/10"
            onPointerDown={(event) => {
              if (event.target === event.currentTarget) closeDeleteConfirm();
            }}
          />
          <div
            ref={deletePopoverRef}
            role="dialog"
            aria-label="Delete message confirmation"
            className="fixed z-[80] w-64 rounded-xl border bg-background p-3 shadow-xl"
            style={
              deleteMenuPosition
                ? { left: deleteMenuPosition.left, top: deleteMenuPosition.top }
                : { left: -9999, top: -9999, visibility: "hidden" }
            }
          >
            <p className="text-sm font-medium">Delete this message?</p>
            <p className="mt-1 text-xs text-muted-foreground">
              This will delete this message for all users in the chat. This cannot be undone.
            </p>
            <div className="mt-3 flex justify-end gap-2">
              <Button type="button" size="sm" variant="ghost" onClick={closeDeleteConfirm}>
                Cancel
              </Button>
              <Button
                type="button"
                size="sm"
                variant="destructive"
                onClick={() => {
                  const messageId = deleteConfirmId;
                  closeDeleteConfirm();
                  if (messageId) void handleDeleteOne(messageId);
                }}
              >
                Delete for everyone
              </Button>
            </div>
          </div>
        </>
      )}

      {showSeed && (
        <SeedPanel
          room={storedRoom}
          isNew={newSeed}
          onClose={() => {
            setShowSeed(false);
            setNewSeed(false);
          }}
        />
      )}
    </div>
  );
}
