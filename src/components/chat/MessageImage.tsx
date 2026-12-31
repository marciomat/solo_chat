"use client";

import { useEffect, useMemo, useState } from "react";
import { X } from "lucide-react";
import type { Message } from "../../../jazz.generated";
import { decryptImage, toArrayBuffer } from "@/lib/crypto/message";
import { deriveImageKey } from "@/lib/crypto/seed";
import { blobToPng } from "@/lib/images/process";

interface MessageImageProps {
  message: Message;
  encryptionKey: Uint8Array;
  roomId: string;
  onImageReady?: (messageId: string, pngBlob: Blob) => void;
}

export function MessageImage({ message, encryptionKey, roomId, onImageReady }: MessageImageProps) {
  const [url, setUrl] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  const [open, setOpen] = useState(false);
  const imageKey = useMemo(() => deriveImageKey(encryptionKey), [encryptionKey]);
  const timestampMs = message.timestamp.getTime();

  useEffect(() => {
    if (!message.imageNonce) return;
    let cancelled = false;
    let objectUrl: string | null = null;
    setUrl(null);
    setFailed(false);

    const run = async () => {
      try {
        const response = await fetch(`/api/rooms/${roomId}/messages/${message.id}/image`, {
          credentials: "include",
        });
        if (!response.ok) throw new Error("Image fetch failed");
        const ciphertext = new Uint8Array(await response.arrayBuffer());
        const plaintext = await decryptImage(imageKey, ciphertext, message.imageNonce!, {
          roomId: message.roomId,
          messageId: message.id,
          epoch: message.epoch,
          senderDeviceId: message.senderDeviceId,
          timestamp: new Date(timestampMs),
        });
        if (cancelled) return;
        const jpegBlob = new Blob([toArrayBuffer(plaintext)], { type: "image/jpeg" });
        objectUrl = URL.createObjectURL(jpegBlob);
        setUrl(objectUrl);
        void blobToPng(jpegBlob)
          .then((pngBlob) => {
            if (!cancelled) onImageReady?.(message.id, pngBlob);
          })
          .catch(() => {});
      } catch {
        if (!cancelled) setFailed(true);
      }
    };

    void run();
    return () => {
      cancelled = true;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
    // imageNonce is immutable for a given message id; avoid refetching on row object identity changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [roomId, message.id, message.roomId, message.epoch, message.senderDeviceId, timestampMs, imageKey, onImageReady]);

  if (!message.imageNonce) return null;

  if (failed) {
    return (
      <div className="rounded-xl border border-dashed px-3 py-4 text-xs text-muted-foreground">
        Image unavailable
      </div>
    );
  }

  if (!url) {
    return (
      <div
        className="animate-pulse rounded-xl bg-muted"
        style={{
          width: Math.min(260, message.imageWidth ?? 220),
          aspectRatio:
            message.imageWidth && message.imageHeight
              ? `${message.imageWidth} / ${message.imageHeight}`
              : "4 / 3",
        }}
        aria-label="Loading image"
      />
    );
  }

  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        className="block max-w-full overflow-hidden rounded-xl border focus:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        aria-label="Open image full size"
      >
        <img
          src={url}
          alt="Shared image"
          width={message.imageWidth ?? undefined}
          height={message.imageHeight ?? undefined}
          draggable={false}
          className="max-h-[320px] w-auto max-w-full select-none object-contain"
          style={{ WebkitTouchCallout: "none" }}
        />
      </button>

      {open && (
        <div
          className="fixed inset-0 z-[60] flex items-center justify-center bg-black/90 safe-modal"
          role="dialog"
          aria-modal="true"
          aria-label="Full-size image"
          onClick={() => setOpen(false)}
        >
          <button
            type="button"
            className="absolute safe-close rounded-full bg-black/60 p-2 text-white"
            onClick={() => setOpen(false)}
            aria-label="Close image"
          >
            <X className="h-5 w-5" />
          </button>
          <img
            src={url}
            alt="Shared image full size"
            className="max-h-[95dvh] max-w-[95vw] object-contain"
            onClick={(event) => event.stopPropagation()}
          />
        </div>
      )}
    </>
  );
}
