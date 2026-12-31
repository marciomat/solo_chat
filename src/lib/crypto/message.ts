const encoder = new TextEncoder();
const decoder = new TextDecoder();

export interface MessagePlaintext {
  v: 1;
  text: string;
}

export interface EncryptedMessage {
  ciphertext: Uint8Array;
  nonce: Uint8Array;
}

function aadFor(params: {
  type: "text" | "image";
  roomId: string;
  messageId: string;
  epoch: number;
  senderDeviceId: string;
  timestamp: string;
}): ArrayBuffer {
  return toArrayBuffer(
    encoder.encode(
      `solo/v1|${params.type}|${params.roomId}|${params.messageId}|${params.epoch}|${params.senderDeviceId}|${params.timestamp}`,
    ),
  );
}

export function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

async function importKey(raw: Uint8Array): Promise<CryptoKey> {
  return crypto.subtle.importKey("raw", toArrayBuffer(raw), { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
}

export async function encryptText(
  keyBytes: Uint8Array,
  plaintext: MessagePlaintext,
  params: {
    roomId: string;
    messageId: string;
    epoch: number;
    senderDeviceId: string;
    timestamp: Date;
  },
): Promise<EncryptedMessage> {
  const key = await importKey(keyBytes);
  const nonce = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = await crypto.subtle.encrypt(
    {
      name: "AES-GCM",
      iv: toArrayBuffer(nonce),
      additionalData: aadFor({ type: "text", ...params, timestamp: params.timestamp.toISOString() }),
    },
    key,
    encoder.encode(JSON.stringify(plaintext)),
  );
  return { ciphertext: new Uint8Array(ciphertext), nonce };
}

export async function decryptText(
  keyBytes: Uint8Array,
  ciphertext: Uint8Array,
  nonce: Uint8Array,
  params: {
    roomId: string;
    messageId: string;
    epoch: number;
    senderDeviceId: string;
    timestamp: Date;
  },
): Promise<MessagePlaintext> {
  const key = await importKey(keyBytes);
  const plaintext = await crypto.subtle.decrypt(
    {
      name: "AES-GCM",
      iv: toArrayBuffer(nonce),
      additionalData: aadFor({ type: "text", ...params, timestamp: params.timestamp.toISOString() }),
    },
    key,
    toArrayBuffer(ciphertext),
  );
  const parsed = JSON.parse(decoder.decode(plaintext)) as MessagePlaintext;
  if (parsed.v !== 1 || typeof parsed.text !== "string") throw new Error("Unsupported message format");
  return parsed;
}

export async function encryptImage(
  keyBytes: Uint8Array,
  imageBytes: Uint8Array,
  params: {
    roomId: string;
    messageId: string;
    epoch: number;
    senderDeviceId: string;
    timestamp: Date;
  },
): Promise<EncryptedMessage> {
  const key = await importKey(keyBytes);
  const nonce = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = await crypto.subtle.encrypt(
    {
      name: "AES-GCM",
      iv: toArrayBuffer(nonce),
      additionalData: aadFor({ type: "image", ...params, timestamp: params.timestamp.toISOString() }),
    },
    key,
    toArrayBuffer(imageBytes),
  );
  return { ciphertext: new Uint8Array(ciphertext), nonce };
}

export async function decryptImage(
  keyBytes: Uint8Array,
  ciphertext: Uint8Array,
  nonce: Uint8Array,
  params: {
    roomId: string;
    messageId: string;
    epoch: number;
    senderDeviceId: string;
    timestamp: Date;
  },
): Promise<Uint8Array> {
  const key = await importKey(keyBytes);
  const plaintext = await crypto.subtle.decrypt(
    {
      name: "AES-GCM",
      iv: toArrayBuffer(nonce),
      additionalData: aadFor({ type: "image", ...params, timestamp: params.timestamp.toISOString() }),
    },
    key,
    toArrayBuffer(ciphertext),
  );
  return new Uint8Array(plaintext);
}
