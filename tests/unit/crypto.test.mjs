import test from "node:test";
import assert from "node:assert/strict";
import {
  base64UrlToBytes,
  bytesToBase64Url,
  deriveEncryptionKey,
  deriveImageKey,
  deriveSeedKeys,
  entropyFromSeed,
  keysFromEntropy,
} from "../.tmp/seed.mjs";
import {
  decryptImage,
  decryptText,
  encryptImage,
  encryptText,
} from "../.tmp/message.mjs";
import { buildInviteLink, parseInviteLink } from "../.tmp/api.mjs";

const SEED = "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";
const ROOM_ID = "11111111-1111-4111-8111-111111111111";

const VECTOR = {
  entropy: "AAAAAAAAAAAAAAAAAAAAAA",
  seedLookup: "4GNr4v_u0K8SxdtKff9e6itnqoxVL5RQFMiNBsGDb5s",
  roomAuthToken: "jMdb_oApWbTt4tKaSlXUNI4n5-LihqCsYykL1H-WqWI",
  encryptionKey: "_pUBmuTVeVXAZY7jyY5IZksiV95uWGpIg4gJysnN01o",
  imageKey: "usX3Bf6RbdNe6449eS2uC2mljfJBUzA2Y9UWuuG9ppg",
};

test("BIP-39 seed derives stable keys (fixed vectors)", () => {
  const keys = deriveSeedKeys(SEED);
  assert.equal(bytesToBase64Url(keys.entropy), VECTOR.entropy);
  assert.equal(keys.seedLookup, VECTOR.seedLookup);
  assert.equal(keys.roomAuthToken, VECTOR.roomAuthToken);

  const encryptionKey = deriveEncryptionKey(keys.entropy, ROOM_ID);
  const imageKey = deriveImageKey(encryptionKey);
  assert.equal(bytesToBase64Url(encryptionKey), VECTOR.encryptionKey);
  assert.equal(bytesToBase64Url(imageKey), VECTOR.imageKey);
});

test("seed input is normalized and invalid mnemonics are rejected", () => {
  const canonical = deriveSeedKeys(SEED);
  const messy = deriveSeedKeys(`  ${SEED.toUpperCase().replace(/ /g, "   ")}  `);
  assert.deepEqual(messy.entropy, canonical.entropy);
  assert.equal(messy.seedLookup, canonical.seedLookup);
  assert.equal(bytesToBase64Url(entropyFromSeed(SEED)), VECTOR.entropy);
  assert.throws(() => deriveSeedKeys("not a valid seed phrase"));
});

test("encryption and image keys are domain separated per room", () => {
  const { entropy } = deriveSeedKeys(SEED);
  const otherRoom = "22222222-2222-4222-8222-222222222222";
  const keyA = deriveEncryptionKey(entropy, ROOM_ID);
  const keyB = deriveEncryptionKey(entropy, otherRoom);
  assert.notDeepEqual(keyA, keyB);
  assert.notDeepEqual(deriveImageKey(keyA), keyA);
  assert.notDeepEqual(deriveImageKey(keyA), deriveImageKey(keyB));
  assert.deepEqual(keysFromEntropy(entropy).seedLookup, VECTOR.seedLookup);
});

test("base64url helpers round-trip and reject invalid input", () => {
  const bytes = new Uint8Array([0, 1, 2, 250, 251, 252, 253, 254, 255]);
  const encoded = bytesToBase64Url(bytes);
  assert.equal(encoded.includes("+"), false);
  assert.equal(encoded.includes("/"), false);
  assert.equal(encoded.includes("="), false);
  assert.deepEqual(base64UrlToBytes(encoded), bytes);
  assert.equal(base64UrlToBytes("!!!"), null);
});

test("invite links parse strictly and reject malformed payloads", () => {
  const k = bytesToBase64Url(new Uint8Array(16).fill(9));
  const valid = `https://solo.example/chat#v=1&r=${ROOM_ID}&k=${k}`;
  const parsed = parseInviteLink(valid);
  assert.ok(parsed);
  assert.equal(parsed.roomId, ROOM_ID);
  assert.deepEqual(parsed.entropy, new Uint8Array(16).fill(9));

  assert.equal(buildInviteLink(ROOM_ID, new Uint8Array(16).fill(9)), `/chat#v=1&r=${ROOM_ID}&k=${k}`);
  assert.equal(parseInviteLink(`https://solo.example/chat#v=2&r=${ROOM_ID}&k=${k}`), null);
  assert.equal(parseInviteLink(`https://solo.example/chat#v=1&r=not-a-uuid&k=${k}`), null);
  assert.equal(parseInviteLink(`https://solo.example/chat#v=1&r=${ROOM_ID}&k=AAAA`), null);
  assert.equal(parseInviteLink(`https://solo.example/chat#v=1&r=${ROOM_ID}`), null);
  assert.equal(parseInviteLink("not a link"), null);
});

const KEY = new Uint8Array(32).fill(7);
const PARAMS = {
  roomId: ROOM_ID,
  messageId: "33333333-3333-4333-8333-333333333333",
  epoch: 1,
  senderDeviceId: "device-a",
  timestamp: new Date("2026-01-01T00:00:00.000Z"),
};

test("AES-GCM text round-trip and randomized nonces", async () => {
  const plaintext = { v: 1, text: "hello staging" };
  const first = await encryptText(KEY, plaintext, PARAMS);
  const second = await encryptText(KEY, plaintext, PARAMS);
  assert.equal(first.nonce.length, 12);
  assert.notDeepEqual(first.nonce, second.nonce);
  assert.notDeepEqual(first.ciphertext, second.ciphertext);
  assert.deepEqual(await decryptText(KEY, first.ciphertext, first.nonce, PARAMS), plaintext);
});

test("AES-GCM text rejects tampered ciphertext and AAD fields", async () => {
  const encrypted = await encryptText(KEY, { v: 1, text: "secret" }, PARAMS);

  const flip = (bytes, index) => {
    const copy = new Uint8Array(bytes);
    copy[index] ^= 1;
    return copy;
  };

  await assert.rejects(() => decryptText(KEY, flip(encrypted.ciphertext, 0), encrypted.nonce, PARAMS));
  await assert.rejects(() => decryptText(KEY, encrypted.ciphertext, flip(encrypted.nonce, 0), PARAMS));
  await assert.rejects(() =>
    decryptText(new Uint8Array(32).fill(8), encrypted.ciphertext, encrypted.nonce, PARAMS),
  );

  const variants = [
    { ...PARAMS, roomId: "22222222-2222-4222-8222-222222222222" },
    { ...PARAMS, messageId: "44444444-4444-4444-8444-444444444444" },
    { ...PARAMS, epoch: 2 },
    { ...PARAMS, senderDeviceId: "device-b" },
    { ...PARAMS, timestamp: new Date("2026-01-01T00:00:00.001Z") },
  ];
  for (const variant of variants) {
    await assert.rejects(() => decryptText(KEY, encrypted.ciphertext, encrypted.nonce, variant));
  }
});

test("AES-GCM image round-trip and domain separation from text", async () => {
  const image = new Uint8Array([0, 1, 2, 3, 4, 250, 251, 252]);
  const encrypted = await encryptImage(KEY, image, PARAMS);
  assert.deepEqual(await decryptImage(KEY, encrypted.ciphertext, encrypted.nonce, PARAMS), image);
  await assert.rejects(() => decryptText(KEY, encrypted.ciphertext, encrypted.nonce, PARAMS));

  const text = await encryptText(KEY, { v: 1, text: "not an image" }, PARAMS);
  await assert.rejects(() => decryptImage(KEY, text.ciphertext, text.nonce, PARAMS));
});
