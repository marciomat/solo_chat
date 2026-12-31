import { schema as s } from "jazz-tools";

export const schema = s.defineSchema({
  rooms: s
    .table({
      roomId: s.string(),
      createdAt: s.timestamp(),
      deleteEpoch: s.int(),
    })
    .history("latest"),

  messages: s
    .table({
      roomId: s.string(),
      epoch: s.int(),
      ciphertext: s.bytes(),
      nonce: s.bytes(),
      senderDeviceId: s.string(),
      timestamp: s.timestamp(),
      imageKey: s.string().optional(),
      imageNonce: s.bytes().optional(),
      imageWidth: s.int().optional(),
      imageHeight: s.int().optional(),
    })
    .history("latest")
    .indexOnly(["roomId"])
    .compositeIndex(["roomId", "epoch", "timestamp"]),

  readReceipts: s
    .table({
      roomId: s.string(),
      epoch: s.int(),
      messageId: s.uuid(),
      deviceId: s.string(),
      readAt: s.timestamp(),
    })
    .history("latest")
    .indexOnly(["roomId", "messageId"]),
});

const { definePermissions, session, allOf, exists } = schema;

const isRoom = { roomId: session.identity.subject };

export const permissions = definePermissions({
  rooms: {
    read: isRoom,
    insert: false,
    update: false,
    delete: false,
  },
  messages: {
    read: isRoom,
    insert: (message) =>
      allOf(
        isRoom,
        exists.rooms({ roomId: message.roomId, deleteEpoch: message.epoch }),
      ),
    update: false,
    delete: false,
  },
  readReceipts: {
    read: isRoom,
    insert: (receipt) =>
      allOf(
        isRoom,
        exists.rooms({ roomId: receipt.roomId, deleteEpoch: receipt.epoch }),
      ),
    update: false,
    delete: false,
  },
});
