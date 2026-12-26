import { describe, expect, it, vi } from "vitest";
import { bytesToBase64 } from "@/lib/crypto/encoding";
import { DELIVERY_ACCESS_KEY_BYTES } from "@/lib/crypto/sealed-sender";
import { MemoryBlockedSenderStore } from "@/lib/db/blocked-sender-store";
import { InMemorySealedSenderStore, SealedSenderService } from "@/lib/session/sealed-sender-service";
import { dispatchPlaintext } from "@/lib/session/inbound/dispatch";
import type { InboundRuntime } from "@/lib/session/inbound/types";
import { SyncOutgoingSender } from "@/lib/session/sync/outgoing-sender";
import type { Conversation } from "@/lib/db/types";

type OutgoingSenderHost = ConstructorParameters<typeof SyncOutgoingSender>[0];

const ALICE = "10000000-0000-4000-8000-000000000001";
const BOB = "20000000-0000-4000-8000-000000000002";
const DEV_BOB = "90000000-0000-4000-8000-000000000002";
const DEV_MISMATCH = "90000000-0000-4000-8000-000000000099";
const KEY_1 = bytesToBase64(new Uint8Array(DELIVERY_ACCESS_KEY_BYTES).fill(0x21));
const KEY_2 = bytesToBase64(new Uint8Array(DELIVERY_ACCESS_KEY_BYTES).fill(0x42));
const KEY_SHORT = bytesToBase64(new Uint8Array(8).fill(0x55));

function makeSealed(clock = () => 1_000) {
  const store = new InMemorySealedSenderStore();
  const svc = new SealedSenderService({
    api: {} as never,
    store,
    getServerConfig: () => ({ serverId: "srv-1", senderCertPublicKey: "AAAA" }),
    getLocalIdentity: async () => null,
    lookupVerifiedDevice: async () => null,
    clock,
  });
  return { store, svc };
}

function makeRuntime(sealedSender: SealedSenderService): InboundRuntime {
  const ack = vi.fn(async () => undefined);
  return {
    deps: {
      sealedSender,
      messagesApi: { ack },
      messageStore: {
        getByClientId: async () => null,
        getByServerEnvelopeId: async () => null,
        insert: async () => undefined,
        updateStatus: async () => undefined,
      },
      conversationStore: { upsert: async () => undefined, getById: async () => null },
      attemptStore: { clear: async () => undefined },
    },
    clock: () => 5_000,
    emitMessageRequestsChanged: () => undefined,
    scheduleBackgroundSend: () => undefined,
  } as unknown as InboundRuntime;
}

const conv: Conversation = {
  id: "conv-1",
  peerUserId: BOB,
  peerUsername: "bob",
  peerDeviceId: DEV_BOB,
  lastMessagePreview: "",
  lastMessageAt: 0,
  unreadCount: 0,
};

describe("SEC-91 inbound obj.dk wiring & outbound block gating", () => {
  it("parses valid 16-byte dk from authenticated direct payload, stores by senderDeviceId, and triggers flush", async () => {
    const { svc } = makeSealed();
    const flushed: string[] = [];
    svc.setOnPeerDeliveryKeyAvailable((deviceId) => flushed.push(deviceId));
    const rt = makeRuntime(svc);

    await dispatchPlaintext(
      rt,
      { id: "e1", senderUserId: BOB, senderDeviceId: DEV_BOB, messageType: 3, ciphertextBase64: "", createdAt: new Date(1000).toISOString() },
      conv,
      JSON.stringify({ v: 1, t: "text", body: "hi", cid: "c1", dk: KEY_1, dkt: 2000 }),
    );
    expect(await svc.getPeerDeliveryKey(DEV_BOB)).toBe(KEY_1);
    expect(flushed).toEqual([DEV_BOB]);

    // Stale dkt must NOT overwrite newer key or trigger flush.
    await dispatchPlaintext(
      rt,
      { id: "e2", senderUserId: BOB, senderDeviceId: DEV_BOB, messageType: 3, ciphertextBase64: "", createdAt: new Date(1500).toISOString() },
      conv,
      JSON.stringify({ v: 1, t: "text", body: "old", cid: "c2", dk: KEY_2, dkt: 1500 }),
    );
    expect(await svc.getPeerDeliveryKey(DEV_BOB)).toBe(KEY_1);
    expect(flushed).toEqual([DEV_BOB]);

    // Newer dkt DOES replace key and triggers flush.
    await dispatchPlaintext(
      rt,
      { id: "e3", senderUserId: BOB, senderDeviceId: DEV_BOB, messageType: 3, ciphertextBase64: "", createdAt: new Date(3000).toISOString() },
      conv,
      JSON.stringify({ v: 1, t: "text", body: "new", cid: "c3", dk: KEY_2, dkt: 3000 }),
    );
    expect(await svc.getPeerDeliveryKey(DEV_BOB)).toBe(KEY_2);
    expect(flushed).toEqual([DEV_BOB, DEV_BOB]);
  });

  it("ignores invalid dk, mismatched senderUserId, and group-channel payloads", async () => {
    const { svc } = makeSealed();
    const flushed: string[] = [];
    svc.setOnPeerDeliveryKeyAvailable((d) => flushed.push(d));
    const rt = makeRuntime(svc);

    // Wrong byte length (8 bytes instead of 16).
    await dispatchPlaintext(
      rt,
      { id: "e-short", senderUserId: BOB, senderDeviceId: DEV_BOB, messageType: 3, ciphertextBase64: "", createdAt: new Date(1000).toISOString() },
      conv,
      JSON.stringify({ v: 1, t: "text", body: "bad", cid: "c-short", dk: KEY_SHORT, dkt: 2000 }),
    );
    // Spoofed/mismatched senderUserId.
    await dispatchPlaintext(
      rt,
      { id: "e-spoof", senderUserId: ALICE, senderDeviceId: DEV_MISMATCH, messageType: 3, ciphertextBase64: "", createdAt: new Date(1000).toISOString() },
      conv,
      JSON.stringify({ v: 1, t: "text", body: "spoof", cid: "c-spoof", dk: KEY_1, dkt: 2000 }),
    );
    // Group channel must not teach 1:1 peer key.
    await dispatchPlaintext(
      rt,
      { id: "e-grp", senderUserId: BOB, senderDeviceId: DEV_BOB, groupId: "g1", messageType: 4, ciphertextBase64: "", createdAt: new Date(1000).toISOString() },
      conv,
      JSON.stringify({ v: 1, t: "text", body: "grp", cid: "c-grp", dk: KEY_1, dkt: 2000 }),
      { channel: "group" },
    );

    expect(await svc.getPeerDeliveryKey(DEV_BOB)).toBeNull();
    expect(await svc.getPeerDeliveryKey(DEV_MISMATCH)).toBeNull();
    expect(flushed).toEqual([]);
  });

  it("withDeliveryKey attaches dk+dkt for accepted contacts and omits dk for blocked senders", async () => {
    const { svc } = makeSealed(() => 9999);
    const ownKey = await svc.getOwnDeliveryKeyBase64();
    const blocked = new MemoryBlockedSenderStore();
    await blocked.block({ senderUserId: BOB, senderDeviceId: DEV_BOB, blockedAtMs: 1000 });

    const outgoing = new SyncOutgoingSender({
      getSealedSender: () => svc,
      blockedSenderStore: blocked,
      clock: () => 9999,
    } as unknown as OutgoingSenderHost);

    const payload = JSON.stringify({ v: 1, t: "text", body: "hello", cid: "c1" });
    const forBlocked = JSON.parse(await outgoing.withDeliveryKey(payload, { userId: BOB, deviceId: DEV_BOB }));
    expect(forBlocked.dk).toBeUndefined();

    const forAllowed = JSON.parse(await outgoing.withDeliveryKey(payload, { userId: ALICE, deviceId: "dev-ok" }));
    expect(forAllowed.dk).toBe(ownKey);
    expect(forAllowed.dkt).toBe(9999);
  });
});
