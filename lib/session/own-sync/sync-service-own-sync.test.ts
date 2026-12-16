/**
 * Phase 3 round 1 — SyncService send side of own-device sync (memory stores, fake crypto that
 * passes plaintext through). Random users / devices per test.
 *
 *  - a 1:1 text goes to the contact as is and to our other device as a sync_sent transcript;
 *  - receipts never go to our own devices;
 *  - reading messages here queues ONE padded sync_read (after the delay) to our other devices only,
 *    with the real read time; nothing is sent when we have no other device.
 */
import { randomUUID } from "node:crypto";

import { describe, expect, it } from "vitest";

import { MemoryEnvelopeAttemptStore } from "@/lib/db/envelope-attempt-store";
import { MemoryEnvelopeQuarantineStore } from "@/lib/db/envelope-quarantine-store";
import { MemoryOutboxStore } from "@/lib/db/outbox-store";
import type { LocalMessage } from "@/lib/db/types";
import { READ_SYNC_PAD_BUCKETS, parseOwnSync } from "@/lib/protocol/own-sync";
import { serializeReceiptPayload } from "@/lib/protocol/payload";
import { SyncService } from "@/lib/session/sync-service";
import {
  MemoryConversationStore,
  MemoryIdentityStore,
  MemoryMessageStore,
  MemoryReactionStore,
  MemorySessionStore,
} from "@/lib/test/memory-stores";

function setup(opts?: { otherOwnDevice?: boolean }) {
  let now = 70_000_000;
  const me = randomUUID();
  const myDevice = randomUUID();
  const myOther = randomUUID();
  const peer = randomUUID();
  const peerDevice = randomUUID();
  const conversationId = randomUUID();
  const sent: { userId: string; deviceId: string; plaintext: string }[] = [];
  const identity = new MemoryIdentityStore();
  identity.local = { userId: me, deviceId: myDevice, username: "me", registrationId: 1, identityKeyPublic: new Uint8Array(32) };
  const conversations = new MemoryConversationStore();
  conversations.conversations.set(conversationId, {
    id: conversationId,
    peerUserId: peer,
    peerUsername: "peer",
    peerDeviceId: peerDevice,
    lastMessagePreview: "",
    lastMessageAt: 0,
    unreadCount: 0,
  });
  const messages = new MemoryMessageStore();
  const sync = new SyncService(
    {
      abortBackground: async () => undefined,
      send: async (req: { recipientUserId: string; recipientDeviceId: string; ciphertextBase64: string }) => {
        sent.push({ userId: req.recipientUserId, deviceId: req.recipientDeviceId, plaintext: Buffer.from(req.ciphertextBase64, "base64").toString("utf8") });
        return { envelopeId: randomUUID() };
      },
    } as never,
    {
      runWithTransportPaused: async <T>(fn: () => Promise<T>) => fn(),
      setPreKeysLowHandler: () => undefined,
      setSessionResetHandler: () => undefined,
      setEnvelopeHandler: () => undefined,
      setConnectionHandler: () => undefined,
    } as never,
    {
      encryptOutgoing: async (userId: string, deviceId: string, plaintext: string) => ({
        recipientUserId: userId,
        recipientDeviceId: deviceId,
        messageType: 2,
        ciphertextBase64: Buffer.from(plaintext).toString("base64"),
      }),
      replenishLocalPreKeysIfNeeded: async () => undefined,
    } as never,
    messages,
    conversations,
    identity,
    { getAccessToken: async () => "tok", clearSessionExpired: async () => undefined, getDeviceId: async () => myDevice } as never,
    new MemoryReactionStore(),
    null,
    {
      quarantineStore: new MemoryEnvelopeQuarantineStore(),
      attemptStore: new MemoryEnvelopeAttemptStore(),
      sessionResetApi: { request: async () => undefined } as never,
      sessionStore: new MemorySessionStore(),
      outboxStore: new MemoryOutboxStore(),
      clock: () => now,
      readSyncDelayMs: () => 60_000, // long: the test flushes by hand
      deviceDirectory: {
        sendableDevices: async (userId: string) =>
          userId === me
            ? [{ deviceId: myDevice }, ...(opts?.otherOwnDevice === false ? [] : [{ deviceId: myOther }])]
            : [{ deviceId: peerDevice }],
      },
    },
  );
  return { sync, sent, messages, conversations, me, myOther, peer, peerDevice, conversationId, advance: (ms: number) => void (now += ms), get now() { return now; } };
}

function incoming(conversationId: string, from: string): LocalMessage {
  return {
    id: randomUUID(),
    clientId: randomUUID(),
    conversationId,
    direction: "incoming",
    kind: "text",
    plaintext: "hello",
    status: "delivered",
    senderDeviceId: randomUUID(),
    senderUserId: from,
    createdAt: Date.now(),
  };
}

describe("SyncService — own-device sync (send side)", () => {
  it("receipts never go to our own devices", async () => {
    const t = setup();
    const conv = (await t.conversations.getById(t.conversationId))!;
    await t.sync.encryptAndPost(conv, serializeReceiptPayload([randomUUID()], { kind: "delivered" }));
    expect(t.sent.map((s) => s.userId)).toEqual([t.peer]);
  });

  it("reading here sends one padded sync_read with the real read time, to our other device only", async () => {
    const t = setup();
    const msgs = [incoming(t.conversationId, t.peer), incoming(t.conversationId, t.peer)];
    for (const m of msgs) await t.messages.insert(m);
    const readAt = t.now;
    expect(await t.sync.markMessagesRead(t.conversationId, msgs)).toBe(2);
    expect(t.sent).toHaveLength(0); // waits for the delay
    expect(await t.sync.markMessagesRead(t.conversationId, msgs)).toBe(0); // already read
    t.advance(5_000);
    expect(await t.sync.flushReadSync()).toBe(2);
    expect(t.sent.map((s) => s.deviceId)).toEqual([t.myOther]);
    const wire = t.sent[0]!.plaintext;
    expect(READ_SYNC_PAD_BUCKETS).toContain(wire.length as never);
    const p = parseOwnSync(wire);
    expect(p?.kind).toBe("read");
    if (p?.kind === "read") {
      expect(p.payload.items.map((i) => i.m).sort()).toEqual(msgs.map((m) => m.clientId).sort());
      expect(p.payload.items.every((i) => i.c === t.peer && i.s === t.peer && i.a === readAt && !i.g)).toBe(true);
    }
  });

  it("with no other own device, reads are kept locally and nothing is sent", async () => {
    const t = setup({ otherOwnDevice: false });
    const m = incoming(t.conversationId, t.peer);
    await t.messages.insert(m);
    expect(await t.sync.markMessagesRead(t.conversationId, [m])).toBe(1);
    await t.sync.flushReadSync();
    expect(t.sent).toHaveLength(0);
  });
});
