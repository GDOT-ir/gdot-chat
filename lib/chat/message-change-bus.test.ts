/**
 * MessageChangeBus + store decorators (milestone 1: live updates instead of polling). Every
 * test builds its own bus, stores and ids.
 */
import { randomUUID } from "node:crypto";

import { describe, expect, it, vi } from "vitest";

import {
  isNotifyingStore,
  MessageChangeBus,
  withAttachmentChangeNotifications,
  withMessageChangeNotifications,
} from "@/lib/chat/message-change-bus";
import type { LocalAttachment, LocalMessage } from "@/lib/db/types";
import { MemoryAttachmentStore, MemoryMessageStore } from "@/lib/test/memory-stores";

function msg(conversationId: string, over: Partial<LocalMessage> = {}): LocalMessage {
  return {
    id: randomUUID(),
    clientId: randomUUID(),
    conversationId,
    direction: "outgoing",
    kind: "text",
    plaintext: `t-${randomUUID()}`,
    status: "pending",
    senderDeviceId: randomUUID(),
    createdAt: Date.now(),
    ...over,
  };
}

function att(over: Partial<LocalAttachment> = {}): LocalAttachment {
  return {
    attachmentId: randomUUID(),
    messageId: randomUUID(),
    kind: "voice",
    mimeType: "audio/mp4",
    plainSizeBytes: 10,
    chunkSize: 10,
    chunkCount: 1,
    mediaKey: new Uint8Array(32),
    noncePrefix: new Uint8Array(8),
    transferState: "uploading",
    uploadedChunks: [],
    downloadedChunks: [],
    createdAt: 1,
    updatedAt: 1,
    ...over,
  };
}

function record(bus: MessageChangeBus) {
  const events: (readonly string[] | null)[] = [];
  bus.subscribe((ids) => events.push(ids));
  return events;
}

describe("MessageChangeBus", () => {
  it("delivers [id] or null to every listener; unsubscribe stops delivery", () => {
    const bus = new MessageChangeBus();
    const a = vi.fn();
    const b = vi.fn();
    const offA = bus.subscribe(a);
    bus.subscribe(b);
    const cid = randomUUID();
    bus.emit(cid);
    bus.emit(null);
    expect(a.mock.calls).toEqual([[[cid]], [null]]);
    expect(b).toHaveBeenCalledTimes(2);
    offA();
    bus.emit(cid);
    expect(a).toHaveBeenCalledTimes(2);
    expect(bus.listenerCount()).toBe(1);
  });

  it("a throwing listener never reaches the writer and does not stop the others", () => {
    const bus = new MessageChangeBus();
    const good = vi.fn();
    bus.subscribe(() => {
      throw new Error("broken screen");
    });
    bus.subscribe(good);
    expect(() => bus.emit(randomUUID())).not.toThrow();
    expect(good).toHaveBeenCalledTimes(1);
  });

  it("a listener that unsubscribes during emit does not skip the next listener", () => {
    const bus = new MessageChangeBus();
    const second = vi.fn();
    const off = bus.subscribe(() => off());
    bus.subscribe(second);
    bus.emit("x");
    expect(second).toHaveBeenCalledTimes(1);
  });
});

describe("withMessageChangeNotifications", () => {
  it("insert emits the row's chat; reads pass through unchanged", async () => {
    const bus = new MessageChangeBus();
    const events = record(bus);
    const raw = new MemoryMessageStore();
    const store = withMessageChangeNotifications(raw, bus);
    const cid = randomUUID();
    const m = msg(cid);
    await store.insert(m);
    expect(events).toEqual([[cid]]);
    expect((await store.getById(m.id))?.plaintext).toBe(m.plaintext);
    expect(events).toHaveLength(1); // reads never emit
  });

  it("updates by id are scoped to the chat learned from insert or read; unknown ids emit null", async () => {
    const bus = new MessageChangeBus();
    const raw = new MemoryMessageStore();
    const cid = randomUUID();
    const known = msg(cid);
    const seenByRead = msg(cid);
    await raw.insert(seenByRead); // written by someone else (not through the wrapper)
    const store = withMessageChangeNotifications(raw, bus);
    await store.insert(known);
    const events = record(bus);

    await store.updateStatus(known.id, "sent");
    await store.updateServerEnvelopeId(known.id, randomUUID());
    await store.updateAttachmentId(known.id, randomUUID());
    expect(events).toEqual([[cid], [cid], [cid]]);

    events.length = 0;
    await store.updateStatus(seenByRead.id, "delivered");
    expect(events).toEqual([null]); // not seen yet
    await store.listByConversation(cid, 50);
    events.length = 0;
    await store.updateStatus(seenByRead.id, "failed");
    expect(events).toEqual([[cid]]);
    expect((await raw.getById(seenByRead.id))?.status).toBe("failed");
  });

  it("delete emits the row's chat (looked up before the row is gone)", async () => {
    const bus = new MessageChangeBus();
    const store = withMessageChangeNotifications(new MemoryMessageStore(), bus);
    const cid = randomUUID();
    const m = msg(cid);
    await store.insert(m);
    const events = record(bus);
    await store.delete(m.id);
    expect(events).toEqual([[cid]]);
    expect(await store.getById(m.id)).toBeNull();
  });

  it("a failed write does not emit", async () => {
    const bus = new MessageChangeBus();
    const raw = new MemoryMessageStore();
    raw.insert = async () => {
      throw new Error("disk full");
    };
    const store = withMessageChangeNotifications(raw, bus);
    const events = record(bus);
    await expect(store.insert(msg(randomUUID()))).rejects.toThrow("disk full");
    expect(events).toEqual([]);
  });

  it("wrapping twice for the same bus is a no-op (no double events); extra members stay reachable", async () => {
    const bus = new MessageChangeBus();
    const raw = new MemoryMessageStore();
    const once = withMessageChangeNotifications(raw, bus);
    const twice = withMessageChangeNotifications(once, bus);
    expect(twice).toBe(once);
    expect(isNotifyingStore(once, bus)).toBe(true);
    expect(isNotifyingStore(raw, bus)).toBe(false);
    const events = record(bus);
    await twice.insert(msg(randomUUID()));
    expect(events).toHaveLength(1);
    expect(twice.messages).toBe(raw.messages);
  });
});

describe("withAttachmentChangeNotifications", () => {
  it("upsert / delete / state or file changes emit; pure chunk progress does not", async () => {
    const bus = new MessageChangeBus();
    const store = withAttachmentChangeNotifications(new MemoryAttachmentStore(), bus);
    const events = record(bus);
    const gid = randomUUID();
    const a = att({ groupId: gid } as Partial<LocalAttachment>);
    await store.upsert(a);
    expect(events).toEqual([[gid]]);

    events.length = 0;
    await store.updateTransfer(a.attachmentId, { uploadedChunks: [0] });
    expect(events).toEqual([]);
    await store.updateTransfer(a.attachmentId, { transferState: "available" });
    await store.updateTransfer(a.attachmentId, { localUri: "file:///x.genc" });
    expect(events).toEqual([null, null]);

    events.length = 0;
    await store.delete(a.attachmentId);
    expect(events).toEqual([null]);
    expect(await store.get(a.attachmentId)).toBeNull();
  });
});
