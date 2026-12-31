"use client";

import { useEffect, useMemo, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { buildInviteLink, buildSeedUrl } from "@/lib/room/api";
import { entropyFromSeed } from "@/lib/crypto/seed";
import { clearNewSeed, type StoredRoom } from "@/lib/room/storage";

interface SeedPanelProps {
  room: StoredRoom;
  isNew: boolean;
  onClose: () => void;
}

export function SeedPanel({ room, isNew, onClose }: SeedPanelProps) {
  const [copied, setCopied] = useState<"seed" | "link" | "seed-url" | null>(null);
  const [baseUrl, setBaseUrl] = useState("");
  const words = useMemo(() => room.seed.split(" "), [room.seed]);
  const inviteLink = useMemo(() => {
    try {
      return buildInviteLink(room.roomId, entropyFromSeed(room.seed));
    } catch {
      return "";
    }
  }, [room]);

  useEffect(() => {
    setBaseUrl(`${window.location.origin}${window.location.pathname}`);
  }, []);

  const seedUrl = useMemo(() => {
    if (!baseUrl) return "";
    try {
      return buildSeedUrl(baseUrl, room.seed);
    } catch {
      return "";
    }
  }, [baseUrl, room.seed]);

  const copy = async (value: string, kind: "seed" | "link" | "seed-url") => {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(kind);
      setTimeout(() => setCopied(null), 1500);
    } catch {
      // Clipboard may be unavailable; user can still read/select the text.
    }
  };

  return (
    <div className="fixed inset-0 z-50 bg-black/70 flex items-center justify-center p-4">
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

        <div className="space-y-2 rounded-lg border bg-muted/30 p-3">
          <div className="space-y-1">
            <div className="text-sm font-medium">URL with seed embedded</div>
            <p className="text-xs text-muted-foreground">
              Convert a Solo Chat URL into a link containing your base64-encoded seed. Anyone who
              opens the link enters this room.
            </p>
          </div>
          <label className="block text-xs text-muted-foreground" htmlFor="seed-base-url">
            Regular URL
          </label>
          <Input
            id="seed-base-url"
            value={baseUrl}
            onChange={(event) => setBaseUrl(event.target.value)}
            placeholder="https://example.com/chat"
            disabled={!baseUrl}
          />
          <Input
            aria-label="URL with seed embedded"
            value={seedUrl}
            readOnly
            onFocus={(event) => event.currentTarget.select()}
            className="font-mono text-xs"
            placeholder="Converting…"
          />
          <Button
            className="w-full"
            variant="secondary"
            disabled={!seedUrl}
            onClick={() => void copy(seedUrl, "seed-url")}
          >
            {copied === "seed-url" ? "Copied URL with seed" : "Copy URL with seed"}
          </Button>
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
