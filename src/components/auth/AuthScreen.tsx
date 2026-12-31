"use client";

import { useEffect, useRef, useState } from "react";
import { entropyToMnemonic } from "@scure/bip39";
import { wordlist } from "@scure/bip39/wordlists/english.js";
import { useJazzSession } from "jazz-tools/react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { ThemeToggle } from "@/components/layout/ThemeToggle";
import { generateSeed } from "@/lib/seed/generate";
import { normalizeSeed, validateSeedWithMessage } from "@/lib/seed/validate";
import {
  createRoomFromSeed,
  joinRoomByInvite,
  joinRoomBySeed,
  parseInviteFromLocation,
  parseRoomLink,
  scrubInviteHash,
} from "@/lib/room/api";
import { getStoredRoom, markNewSeed, setStoredRoom } from "@/lib/room/storage";

export function AuthScreen() {
  const { refresh } = useJazzSession();
  const [mode, setMode] = useState<"create" | "seed" | "link">("create");
  const [seedInput, setSeedInput] = useState("");
  const [linkInput, setLinkInput] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const autoRan = useRef(false);

  useEffect(() => {
    if (autoRan.current) return;
    autoRan.current = true;

    const autoJoin = async () => {
      const link = parseInviteFromLocation();
      if (link) {
        setBusy(true);
        try {
          if ("seed" in link) {
            const { roomId } = await joinRoomBySeed(link.seed);
            setStoredRoom({ roomId, seed: link.seed });
          } else {
            const { roomId } = await joinRoomByInvite(link.roomId, link.entropy);
            const seed = entropyToMnemonic(link.entropy, wordlist);
            setStoredRoom({ roomId, seed });
          }
          scrubInviteHash();
          await refresh();
        } catch (err) {
          setError(err instanceof Error ? err.message : "Could not join link");
        } finally {
          setBusy(false);
        }
        return;
      }

      const stored = getStoredRoom();
      if (!stored) return;
      setBusy(true);
      try {
        const { roomId } = await joinRoomBySeed(stored.seed);
        if (roomId !== stored.roomId) {
          setStoredRoom({ roomId, seed: stored.seed });
        }
        await refresh();
      } catch (err) {
        setError(err instanceof Error ? err.message : "Could not restore room");
      } finally {
        setBusy(false);
      }
    };

    void autoJoin();
  }, [refresh]);

  const handleCreate = async () => {
    setError("");
    setBusy(true);
    try {
      const seed = generateSeed();
      const { roomId } = await createRoomFromSeed(seed);
      setStoredRoom({ roomId, seed });
      markNewSeed();
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not create chat");
    } finally {
      setBusy(false);
    }
  };

  const handleJoinSeed = async () => {
    setError("");
    const validation = validateSeedWithMessage(seedInput);
    if (!validation.isValid) {
      setError(validation.error ?? "Invalid seed");
      return;
    }
    setBusy(true);
    try {
      const seed = normalizeSeed(seedInput);
      const { roomId } = await joinRoomBySeed(seed);
      setStoredRoom({ roomId, seed });
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not join chat");
    } finally {
      setBusy(false);
    }
  };

  const handleJoinLink = async () => {
    setError("");
    const link = parseRoomLink(linkInput);
    if (!link) {
      setError("Invalid invite or seed URL");
      return;
    }
    setBusy(true);
    try {
      if ("seed" in link) {
        const { roomId } = await joinRoomBySeed(link.seed);
        setStoredRoom({ roomId, seed: link.seed });
      } else {
        const { roomId } = await joinRoomByInvite(link.roomId, link.entropy);
        const seed = entropyToMnemonic(link.entropy, wordlist);
        setStoredRoom({ roomId, seed });
      }
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not join chat");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="min-h-[100dvh] flex flex-col">
      <header className="border-b bg-background/95 backdrop-blur sticky top-0 z-40">
        <div className="flex items-center justify-between h-14 px-4 max-w-md mx-auto">
          <span className="font-semibold">Solo Chat</span>
          <ThemeToggle />
        </div>
      </header>

      <main className="flex-1 flex items-center justify-center p-4">
        <div className="w-full max-w-md space-y-4">
          <div className="text-center space-y-2">
            <h1 className="text-3xl font-bold">Solo Chat</h1>
            <p className="text-muted-foreground">
              Private, local-first chat. Your 12-word seed is the key.
            </p>
          </div>

          <Card>
            <CardHeader>
              <CardTitle>Start or join a chat</CardTitle>
              <CardDescription>One active room per device.</CardDescription>
            </CardHeader>
            <CardContent className="space-y-4">
              {mode === "create" && (
                <Button className="w-full h-11" disabled={busy} onClick={() => void handleCreate()}>
                  {busy ? "Creating…" : "Create new chat"}
                </Button>
              )}

              {mode === "seed" && (
                <div className="space-y-2">
                  <Textarea
                    placeholder="Enter your 12-word seed phrase"
                    value={seedInput}
                    onChange={(event) => setSeedInput(event.target.value)}
                    rows={3}
                    disabled={busy}
                  />
                  <Button className="w-full" disabled={busy} onClick={() => void handleJoinSeed()}>
                    {busy ? "Joining…" : "Join with seed"}
                  </Button>
                </div>
              )}

              {mode === "link" && (
                <div className="space-y-2">
                  <Input
                    placeholder="Paste invite link or URL with seed"
                    value={linkInput}
                    onChange={(event) => setLinkInput(event.target.value)}
                    disabled={busy}
                  />
                  <Button className="w-full" disabled={busy} onClick={() => void handleJoinLink()}>
                    {busy ? "Joining…" : "Join with URL"}
                  </Button>
                </div>
              )}

              {error && <p className="text-sm text-destructive break-words">{error}</p>}

              <div className="flex flex-wrap gap-2 text-sm">
                <button
                  className="underline text-muted-foreground"
                  onClick={() => {
                    setMode("create");
                    setError("");
                  }}
                >
                  Create
                </button>
                <button
                  className="underline text-muted-foreground"
                  onClick={() => {
                    setMode("seed");
                    setError("");
                  }}
                >
                  Use seed
                </button>
                <button
                  className="underline text-muted-foreground"
                  onClick={() => {
                    setMode("link");
                    setError("");
                  }}
                >
                  Use invite link
                </button>
              </div>
            </CardContent>
          </Card>
        </div>
      </main>
    </div>
  );
}
