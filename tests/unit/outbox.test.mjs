import test from "node:test";
import assert from "node:assert/strict";
import {
  clearRoomOutbox,
  flushOutbox,
  getOutbox,
  getPendingDeletedMessageIds,
  hasPendingDeleteAll,
  hasPendingOutboxForRoom,
  queueDeleteAll,
  queueDeleteImage,
  queueDeleteMessage,
  removeOutboxOp,
} from "../.tmp/outbox.mjs";

function installLocalStorage() {
  const store = new Map();
  globalThis.window = {};
  globalThis.localStorage = {
    getItem: (key) => (store.has(key) ? store.get(key) : null),
    setItem: (key, value) => store.set(key, String(value)),
    removeItem: (key) => store.delete(key),
  };
  return store;
}

test("outbox queues deletes idempotently and delete-all supersedes per-message deletes", () => {
  installLocalStorage();
  const roomA = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const roomB = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

  queueDeleteMessage(roomA, "m1");
  queueDeleteMessage(roomA, "m1");
  queueDeleteMessage(roomA, "m2");
  assert.equal(getOutbox().length, 2);
  assert.deepEqual([...getPendingDeletedMessageIds(roomA)], ["m1", "m2"]);
  assert.equal(hasPendingOutboxForRoom(roomA), true);
  assert.equal(hasPendingOutboxForRoom(roomB), false);

  queueDeleteAll(roomA);
  assert.equal(hasPendingDeleteAll(roomA), true);
  assert.equal(getPendingDeletedMessageIds(roomA).size, 0);
  assert.equal(getOutbox().filter((op) => op.roomId === roomA).length, 1);

  queueDeleteMessage(roomA, "m3");
  assert.equal(getPendingDeletedMessageIds(roomA).size, 0, "delete-all must suppress later delete-message ops");

  queueDeleteMessage(roomB, "m4");
  removeOutboxOp(`delete-message:${roomB}:m4`);
  assert.equal(getOutbox().some((op) => op.roomId === roomB), false);

  queueDeleteMessage(roomB, "m5");
  clearRoomOutbox(roomA);
  assert.equal(getOutbox().length, 1);
  assert.equal(getOutbox()[0].roomId, roomB);
});

test("outbox queues image cleanup, supersedes it with message delete-all, and flushes the image URL", async () => {
  installLocalStorage();
  const roomId = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
  const originalFetch = globalThis.fetch;
  const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  try {
    Object.defineProperty(globalThis, "navigator", {
      value: { onLine: true },
      configurable: true,
      writable: true,
    });

    queueDeleteImage(roomId, "img1");
    queueDeleteImage(roomId, "img1");
    assert.equal(getOutbox().length, 1);
    assert.equal(getOutbox()[0].type, "delete-image");
    assert.equal(hasPendingOutboxForRoom(roomId), false, "image cleanup must not block starting a new chat");

    const urls = [];
    globalThis.fetch = async (url) => {
      urls.push(url);
      return new Response("{}", { status: 200 });
    };
    const result = await flushOutbox();
    assert.equal(result.changed, true);
    assert.deepEqual(urls, [`/api/rooms/${roomId}/messages/img1/image`]);
    assert.equal(getOutbox().length, 0);

    queueDeleteImage(roomId, "img2");
    queueDeleteMessage(roomId, "img2");
    assert.equal(getOutbox().length, 1);
    assert.equal(getOutbox()[0].type, "delete-message");

    queueDeleteImage(roomId, "img3");
    queueDeleteAll(roomId);
    assert.equal(getOutbox().length, 1);
    assert.equal(getOutbox()[0].type, "delete-all");
  } finally {
    globalThis.fetch = originalFetch;
    if (originalNavigator) Object.defineProperty(globalThis, "navigator", originalNavigator);
    else delete globalThis.navigator;
  }
});

test("outbox flush removes successful and 404 ops, keeps auth/network failures", async () => {
  installLocalStorage();
  const roomId = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
  const originalFetch = globalThis.fetch;
  const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, "navigator");

  try {
    Object.defineProperty(globalThis, "navigator", {
      value: { onLine: true },
      configurable: true,
      writable: true,
    });

    queueDeleteMessage(roomId, "missing");
    globalThis.fetch = async () => new Response("{}", { status: 404 });
    let result = await flushOutbox();
    assert.equal(result.changed, true);
    assert.equal(getOutbox().length, 0);

    queueDeleteMessage(roomId, "ok");
    globalThis.fetch = async () => new Response("{}", { status: 200 });
    result = await flushOutbox();
    assert.equal(result.changed, true);
    assert.equal(getOutbox().length, 0);

    queueDeleteMessage(roomId, "auth");
    globalThis.fetch = async () => new Response("{}", { status: 401 });
    result = await flushOutbox();
    assert.equal(result.blockedByAuth, true);
    assert.equal(getOutbox().length, 1);

    globalThis.fetch = async () => {
      throw new TypeError("network down");
    };
    result = await flushOutbox();
    assert.equal(result.changed, false);
    assert.equal(getOutbox().length, 1);

    queueDeleteAll(roomId);
    globalThis.fetch = async () => new Response("{}", { status: 200 });
    result = await flushOutbox();
    assert.deepEqual(result.deleteAllCompleted, [roomId]);
    assert.equal(getOutbox().length, 0);
  } finally {
    globalThis.fetch = originalFetch;
    if (originalNavigator) Object.defineProperty(globalThis, "navigator", originalNavigator);
    else delete globalThis.navigator;
  }
});
