import { hkdf } from "@noble/hashes/hkdf.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { mnemonicToEntropy } from "@scure/bip39";
import { wordlist } from "@scure/bip39/wordlists/english.js";
import { normalizeSeed } from "@/lib/seed/validate";

const encoder = new TextEncoder();

export function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function base64UrlToBytes(value: string): Uint8Array | null {
  try {
    const padded = value.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((value.length + 3) % 4);
    const binary = atob(padded);
    return Uint8Array.from(binary, (char) => char.charCodeAt(0));
  } catch {
    return null;
  }
}

function derive(entropy: Uint8Array, info: string, salt?: Uint8Array): Uint8Array {
  return hkdf(sha256, entropy, salt, encoder.encode(info), 32);
}

export interface SeedKeys {
  entropy: Uint8Array;
  seedLookup: string;
  roomAuthToken: string;
}

export function deriveSeedKeys(seedPhrase: string): SeedKeys {
  const entropy = mnemonicToEntropy(normalizeSeed(seedPhrase), wordlist);
  return keysFromEntropy(entropy);
}

export function keysFromEntropy(entropy: Uint8Array): SeedKeys {
  return {
    entropy,
    seedLookup: bytesToBase64Url(derive(entropy, "solo/v1/seed-lookup")),
    roomAuthToken: bytesToBase64Url(derive(entropy, "solo/v1/room-auth")),
  };
}

export function deriveEncryptionKey(entropy: Uint8Array, roomId: string): Uint8Array {
  return derive(entropy, "solo/v1/encryption-key", encoder.encode(roomId));
}

export function deriveImageKey(encryptionKey: Uint8Array): Uint8Array {
  return hkdf(sha256, encryptionKey, undefined, encoder.encode("solo/v1/image-key"), 32);
}

export function entropyFromSeed(seedPhrase: string): Uint8Array {
  return mnemonicToEntropy(normalizeSeed(seedPhrase), wordlist);
}
