import { describe, expect, it, vi } from "vitest";
import { ApiError } from "@/lib/api/api-client";
import type { MessagesApi } from "@/lib/api/messages-api";
import type { DeviceSealedCapabilityDto, SealedSenderApi } from "@/lib/api/sealed-sender-api";
import { bytesToBase64 } from "@/lib/crypto/encoding";
import { DELIVERY_ACCESS_KEY_BYTES } from "@/lib/crypto/sealed-sender";
import type { SignalService } from "@/lib/crypto/signal-service";
import { ConversationStore } from "@/lib/db/conversation-store";
import { MessageStore } from "@/lib/db/message-store";
import { MigrationRunner } from "@/lib/db/migration-runner";
import { OutboxStore } from "@/lib/db/outbox-store";
import { SqlSealedSenderStore } from "@/lib/db/sealed-sender-store";
import { SealedSenderService } from "@/lib/session/sealed-sender-service";
import { PEER_KEY_UI_BOUND_MS } from "@/lib/session/sync/sealed-delivery-queue";
import { SyncOutgoingSender } from "@/lib/session/sync/outgoing-sender";
import { SqliteCliDatabase } from "@/lib/test/sqlite-cli-database";

type OutgoingSenderHost = ConstructorParameters<typeof SyncOutgoingSender>[0];

const CONV_1 = "11111111-1111-4111-8111-111111111111";
const ALICE = "10000000-0000-4000-8000-000000000001";
const BOB = "20000000-0000-4000-8000-000000000002";
const DEV_ALICE = "90000000-0000-4000-8000-000000000001";
const DEV_BOB = "90000000-0000-4000-8000-000000000002";
const DEV_ALICE_2 = "90000000-0000-4000-8000-000000000009";
const KEY_OLD = bytesToBase64(new Uint8Array(DELIVERY_ACCESS_KEY_BYTES).fill(0x11));
const KEY_NEW = bytesToBase64(new Uint8Array(DELIVERY_ACCESS_KEY_BYTES).fill(0xcc));

async function createDb() {
  const db = new SqliteCliDatabase();
  await db.open();
  await new MigrationRunner().runMigrations(db);
  const convStore = new ConversationStore(db);
  await convStore.upsert({
    id: CONV_1,
    peerUserId: BOB,
    peerUsername: "bob",
    peerDeviceId: DEV_BOB,
    lastMessagePreview: "",
    lastMessageAt: 0,
    unreadCount: 0,
  });
  return {
    db,
    convStore,
    messageStore: new MessageStore(db),
  };
}

function makeStack(args: {
  clock: () => number;
  sealedStore: SqlSealedSenderStore;
  outboxStore: OutboxStore;
  messageStore: MessageStore;
  convStore: ConversationStore;
  capsImpl: (userId: string) => Promise<DeviceSealedCapabilityDto[]>;
  sealedSendImpl: (body: { accessKeyBase64: string | null; recipientDeviceId: string }) => Promise<{ envelopeId: string }>;
  identifiedSend: ReturnType<typeof vi.fn>;
  sealedConfigured?: boolean;
  sendableDevices?: (userId: string) => Promise<{ deviceId: string }[]>;
}) {
  const sealedApi = {
    getUserCapabilities: vi.fn(args.capsImpl),
    sendSealedMessage: vi.fn(args.sealedSendImpl),
  } as unknown as SealedSenderApi;

  const sealedSender = new SealedSenderService({
    api: sealedApi,
    store: args.sealedStore,
    getServerConfig: () =>
      args.sealedConfigured === false ? null : { serverId: "srv-1", senderCertPublicKey: "AAAA" },
    getLocalIdentity: async () => ({
      userId: ALICE,
      deviceId: DEV_ALICE,
      identityPublicKey: new Uint8Array(32),
      identityPrivateKey: new Uint8Array(32),
    }),
    lookupVerifiedDevice: async () => ({ active: true, identityKey: new Uint8Array(32) }),
    clock: args.clock,
  });

  vi.spyOn(sealedSender, "trySealForDevice").mockImplementation(async (u, d, _t, _ct, skipKey) => {
    const capsMap = await (sealedSender as unknown as { getUserCapabilitiesMap(id: string): Promise<Map<string, DeviceSealedCapabilityDto>> }).getUserCapabilitiesMap(u);
    const cap = capsMap.get(d);
    if (!cap || !cap.sealedSenderSupported) return null;
    let key: string | null = null;
    if (!skipKey && !cap.allowUnidentifiedFromAnyone) {
      key = await args.sealedStore.getPeerDeliveryKey(d);
      if (!key) return null;
    }
    return { sealedBase64: bytesToBase64(new Uint8Array(32).fill(9)), accessKeyBase64: key };
  });

  const outgoing = new SyncOutgoingSender({
    messagesApi: { send: args.identifiedSend } as unknown as MessagesApi,
    signalService: {
      encryptOutgoing: async (recipientUserId: string, recipientDeviceId: string, plaintext: string) => ({
        recipientUserId,
        recipientDeviceId,
        messageType: 3,
        ciphertextBase64: bytesToBase64(new TextEncoder().encode(plaintext)),
      }),
    } as unknown as SignalService,
    messageStore: args.messageStore,
    conversationStore: args.convStore,
    identityStore: {
      getLocalIdentity: async () => ({
        userId: ALICE,
        deviceId: DEV_ALICE,
        username: "alice",
        registrationId: 1,
        identityKeyPublic: new Uint8Array(32),
      }),
    },
    outboxStore: args.outboxStore,
    deviceDirectory: args.sendableDevices ? { sendableDevices: args.sendableDevices } : null,
    getGroupSenderKeyService: () => null,
    getDisappearing: () => null,
    getSealedSender: () => sealedSender,
    clock: args.clock,
    incOutboundInFlight: () => undefined,
    decOutboundInFlight: () => undefined,
  } as unknown as OutgoingSenderHost);

  return { sealedSender, sealedApi, outgoing };
}

describe("SEC-91 durable 1:1 waiting_for_peer_key queue", () => {
  it("refreshes capabilities once on 401 and sends sealed without any identified fallback", async () => {
    const { db, convStore, messageStore } = await createDb();
    const outbox = new OutboxStore(db);
    const sealedStore = new SqlSealedSenderStore(db, { clock: () => 10_000 });
    await sealedStore.setPeerDeliveryKey(DEV_BOB, KEY_OLD);
    const identifiedSend = vi.fn(async () => ({ envelopeId: "bad-identified" }));
    let capCalls = 0;
    const sealedCalls: (string | null)[] = [];

    const stack = makeStack({
      clock: () => 10_000,
      sealedStore,
      outboxStore: outbox,
      messageStore,
      convStore,
      identifiedSend,
      capsImpl: async () => {
        capCalls++;
        // First call returns closed policy; after 401 refresh, peer allows anyone.
        return [{ deviceId: DEV_BOB, sealedSenderSupported: true, allowUnidentifiedFromAnyone: capCalls >= 2 }];
      },
      sealedSendImpl: async (body) => {
        sealedCalls.push(body.accessKeyBase64);
        if (sealedCalls.length === 1) throw new ApiError("Unauthorized", 401);
        return { envelopeId: "env-sealed-retry" };
      },
    });

    const p = await stack.outgoing.prepareOutgoingText(CONV_1, "after-401-refresh");
    await stack.outgoing.deliverOutgoingText(p);

    expect(identifiedSend).not.toHaveBeenCalled();
    expect(sealedCalls).toEqual([KEY_OLD, null]);
    expect((await messageStore.getByClientId(p.clientId))?.status).toBe("sent");
    expect(await outbox.listWaitingForPeerKey(CONV_1, 10_000)).toHaveLength(0);
  });

  it("queues durably on network failure, survives restart, preserves FIFO ordering, and flushes sealed once", async () => {
    const { db, convStore, messageStore } = await createDb();
    let now = 20_000;
    const clock = () => now;
    const outbox1 = new OutboxStore(db);
    const sealedStore1 = new SqlSealedSenderStore(db, { clock });
    await sealedStore1.setPeerDeliveryKey(DEV_BOB, KEY_OLD);
    const identifiedSend = vi.fn(async () => ({ envelopeId: "bad-identified" }));
    const sealedDelivered: string[] = [];
    let failNetwork = true;

    const stack1 = makeStack({
      clock,
      sealedStore: sealedStore1,
      outboxStore: outbox1,
      messageStore,
      convStore,
      identifiedSend,
      capsImpl: async () => [{ deviceId: DEV_BOB, sealedSenderSupported: true, allowUnidentifiedFromAnyone: false }],
      sealedSendImpl: async (body) => {
        if (failNetwork) throw new Error("ECONNRESET");
        sealedDelivered.push(body.accessKeyBase64 ?? "none");
        return { envelopeId: `env-${sealedDelivered.length}` };
      },
    });

    for (const txt of ["m1", "m2", "m3"]) {
      now += 100;
      const p = await stack1.outgoing.prepareOutgoingText(CONV_1, txt);
      await stack1.outgoing.deliverOutgoingText(p);
    }

    expect(identifiedSend).not.toHaveBeenCalled();
    expect(sealedDelivered).toHaveLength(0);
    const waiting = await outbox1.listWaitingForPeerKey(CONV_1, now);
    expect(waiting.map((e) => e.plaintext)).toEqual(["m1", "m2", "m3"]);
    // Generic outbox scans MUST skip waiting_for_peer_key rows.
    expect(await outbox1.listPendingForConversation(CONV_1, now)).toHaveLength(0);
    expect(await outbox1.listPendingMetadataForPeerDevice(DEV_BOB, now)).toHaveLength(0);

    // Past UI bound (7 min), stays queued (never downgraded) and surfaces waiting_for_peer_key.
    now = 20_000 + PEER_KEY_UI_BOUND_MS + 1_000;
    const stillWaiting = await stack1.outgoing.flushWaitingForPeerKey(CONV_1, undefined, true);
    expect(stillWaiting).toEqual({ flushed: 0, waiting: 3 });
    expect(identifiedSend).not.toHaveBeenCalled();
    for (const w of waiting) {
      expect((await messageStore.getByClientId(w.clientMessageId))?.status).toBe("waiting_for_peer_key");
    }

    // Simulated restart: fresh OutboxStore + SqlSealedSenderStore + SyncOutgoingSender on same SQLite DB.
    const outbox2 = new OutboxStore(db);
    const sealedStore2 = new SqlSealedSenderStore(db, { clock });
    failNetwork = false;
    const stack2 = makeStack({
      clock,
      sealedStore: sealedStore2,
      outboxStore: outbox2,
      messageStore,
      convStore,
      identifiedSend,
      capsImpl: async () => [{ deviceId: DEV_BOB, sealedSenderSupported: true, allowUnidentifiedFromAnyone: false }],
      sealedSendImpl: async (body) => {
        sealedDelivered.push(body.accessKeyBase64 ?? "none");
        return { envelopeId: `env-${sealedDelivered.length}` };
      },
    });
    // Wire key-arrival callback just like SyncService.setSealedSender.
    stack2.sealedSender.setOnPeerDeliveryKeyAvailable((deviceId) => {
      stack2.outgoing.resetPeerSealedBackoff(deviceId);
    });
    await stack2.sealedSender.rememberPeerDeliveryKey(DEV_BOB, KEY_NEW);

    // Concurrent flushes share the in-flight promise and never duplicate sends.
    const [f1, f2] = await Promise.all([
      stack2.outgoing.flushWaitingForPeerKey(CONV_1, DEV_BOB),
      stack2.outgoing.flushWaitingForPeerKey(CONV_1, DEV_BOB),
    ]);
    expect(f1.flushed).toBe(3);
    expect(f2.flushed).toBe(3);
    expect(sealedDelivered).toEqual([KEY_NEW, KEY_NEW, KEY_NEW]);
    expect(identifiedSend).not.toHaveBeenCalled();
    expect(await outbox2.listWaitingForPeerKey(CONV_1, now)).toHaveLength(0);
    for (const w of waiting) {
      expect((await messageStore.getByClientId(w.clientMessageId))?.status).toBe("sent");
    }
  });

  it("holds messages with waiting_for_peer_key indicator for permanent no-sealed peers (closed & unsupported)", async () => {
    const { db, convStore, messageStore } = await createDb();
    const outbox = new OutboxStore(db);
    const sealedStore = new SqlSealedSenderStore(db, { clock: () => 50_000 });
    const identifiedSend = vi.fn(async () => ({ envelopeId: "bad-identified" }));

    // Case A: sealedSenderSupported true, allowUnidentifiedFromAnyone false, no peer key.
    const closedStack = makeStack({
      clock: () => 50_000,
      sealedStore,
      outboxStore: outbox,
      messageStore,
      convStore,
      identifiedSend,
      capsImpl: async () => [{ deviceId: DEV_BOB, sealedSenderSupported: true, allowUnidentifiedFromAnyone: false }],
      sealedSendImpl: async () => ({ envelopeId: "unused" }),
    });
    const p1 = await closedStack.outgoing.prepareOutgoingText(CONV_1, "closed-peer");
    await closedStack.outgoing.deliverOutgoingText(p1);
    expect(identifiedSend).not.toHaveBeenCalled();
    expect((await messageStore.getByClientId(p1.clientId))?.status).toBe("waiting_for_peer_key");

    // Case B: sealedSenderSupported false (permanently unsupported).
    const unsupStack = makeStack({
      clock: () => 50_100,
      sealedStore,
      outboxStore: outbox,
      messageStore,
      convStore,
      identifiedSend,
      capsImpl: async () => [{ deviceId: DEV_BOB, sealedSenderSupported: false, allowUnidentifiedFromAnyone: false }],
      sealedSendImpl: async () => ({ envelopeId: "unused" }),
    });
    const p2 = await unsupStack.outgoing.prepareOutgoingText(CONV_1, "unsupported-peer");
    await unsupStack.outgoing.deliverOutgoingText(p2);
    expect(identifiedSend).not.toHaveBeenCalled();
    expect((await messageStore.getByClientId(p2.clientId))?.status).toBe("waiting_for_peer_key");
    expect((await outbox.listWaitingForPeerKey(CONV_1, 50_100)).map((r) => r.plaintext)).toEqual([
      "closed-peer",
      "unsupported-peer",
    ]);
  });

  it("respects explicit unconfigured/disabled sealed sender (identified is user choice, not fallback)", async () => {
    const { db, convStore, messageStore } = await createDb();
    const outbox = new OutboxStore(db);
    const sealedStore = new SqlSealedSenderStore(db, { clock: () => 60_000 });
    const identifiedSend = vi.fn(async () => ({ envelopeId: "env-plain-mode" }));
    const stack = makeStack({
      clock: () => 60_000,
      sealedStore,
      outboxStore: outbox,
      messageStore,
      convStore,
      identifiedSend,
      sealedConfigured: false,
      capsImpl: async () => [],
      sealedSendImpl: async () => ({ envelopeId: "unused" }),
    });

    const p = await stack.outgoing.prepareOutgoingText(CONV_1, "explicit-non-sealed");
    await stack.outgoing.deliverOutgoingText(p);

    expect(identifiedSend).toHaveBeenCalledTimes(1);
    expect((await messageStore.getByClientId(p.clientId))?.status).toBe("sent");
    expect(await outbox.listWaitingForPeerKey(CONV_1, 60_000)).toHaveLength(0);
  });

  it("does not silently downgrade own/linked-device sync copies in postToOwnDevices", async () => {
    const { db, convStore, messageStore } = await createDb();
    const outbox = new OutboxStore(db);
    const sealedStore = new SqlSealedSenderStore(db, { clock: () => 70_000 });
    const identifiedSend = vi.fn(async () => ({ envelopeId: "bad-own-identified" }));
    const stack = makeStack({
      clock: () => 70_000,
      sealedStore,
      outboxStore: outbox,
      messageStore,
      convStore,
      identifiedSend,
      sendableDevices: async () => [{ deviceId: DEV_ALICE }, { deviceId: DEV_ALICE_2 }],
      capsImpl: async () => [{ deviceId: DEV_ALICE_2, sealedSenderSupported: true, allowUnidentifiedFromAnyone: false }],
      sealedSendImpl: async () => {
        throw new Error("should not reach");
      },
    });

    const sentCount = await stack.outgoing.postToOwnDevices('{"v":1,"t":"read"}');
    expect(sentCount).toBe(0);
    expect(identifiedSend).not.toHaveBeenCalled();
  });
});
