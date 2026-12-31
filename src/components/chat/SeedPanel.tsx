"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { buildInviteLink } from "@/lib/room/api";
import { entropyFromSeed } from "@/lib/crypto/seed";
import { clearNewSeed, type StoredRoom } from "@/lib/room/storage";

interface SeedPanelProps {
  room: StoredRoom;
  isNew: boolean;
  onClose: () => void;
}

export function SeedPanel({ room, isNew, onClose }: SeedPanelProps) {
  const [copied, setCopied] = useState<"seed" | "link" | null>(null);
  const copiedTimerRef = useRef<number | null>(null);
  const words = useMemo(() => room.seed.split(" "), [room.seed]);

  useEffect(() => {
    return () => {
      if (copiedTimerRef.current !== null) window.clearTimeout(copiedTimerRef.current);
    };
  }, []);
  const inviteLink = useMemo(() => {
    try {
      return buildInviteLink(room.roomId, entropyFromSeed(room.seed));
    } catch {
      return "";
    }
  }, [room]);

  const copy = async (value: string, kind: "seed" | "link") => {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(kind);
      if (copiedTimerRef.current !== null) window.clearTimeout(copiedTimerRef.current);
      copiedTimerRef.current = window.setTimeout(() => {
        copiedTimerRef.current = null;
        setCopied(null);
      }, 1500);
    } catch {
      // Clipboard may be unavailable; user can still read/select the text.
    }
  };

  return (
    <div className="fixed inset-0 z-50 bg-black/70 flex items-center justify-center safe-modal">
      <div className="w-full max-w-md max-h-[90dvh] overflow-y-auto rounded-lg border bg-background p-4 space-y-4 shadow-xl">
        <div className="space-y-1">
          <h2 className="text-lg font-semibold">
            {isNew ? "Save your 12-word seed" : "Room seed"}
          </h2>
          <p className="text-sm text-muted-foreground">
            Anyone with this seed or invite link can read and send messages. It is the only way to
            reopen this chat on another device.
          </p>
        </div>

        <div className="grid grid-cols-3 gap-2 text-sm font-mono">
          {words.map((word, index) => (
            <div key={`${word}-${index}`} className="rounded bg-muted px-2 py-1">
              <span className="text-muted-foreground mr-1">{index + 1}.</span>
              {word}
            </div>
          ))}
        </div>

        <div className="space-y-2">
          <Button className="w-full" variant="secondary" onClick={() => void copy(room.seed, "seed")}>
            {copied === "seed" ? "Copied seed" : "Copy seed"}
          </Button>
          {inviteLink && (
            <Button className="w-full" variant="secondary" onClick={() => void copy(inviteLink, "link")}>
              {copied === "link" ? "Copied invite link" : "Copy invite link"}
            </Button>
          )}
        </div>

        <Button
          className="w-full"
          onClick={() => {
            clearNewSeed();
            onClose();
          }}
        >
          {isNew ? "I saved my seed" : "Close"}
        </Button>
      </div>
    </div>
  );
}
