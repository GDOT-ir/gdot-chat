import { describe, expect, it, vi } from "vitest";
import { ApiError } from "@/lib/api/api-client";
import type { GroupsApi } from "@/lib/api/groups-api";
import type { SealedSenderApi } from "@/lib/api/sealed-sender-api";
import { bytesToBase64 } from "@/lib/crypto/encoding";
import { DELIVERY_ACCESS_KEY_BYTES } from "@/lib/crypto/sealed-sender";
import { GroupStore } from "@/lib/db/group-store";
import { MigrationRunner } from "@/lib/db/migration-runner";
import { OutboxStore } from "@/lib/db/outbox-store";
import { SqlSealedSenderStore } from "@/lib/db/sealed-sender-store";
import { MemorySenderKeyStore } from "@/lib/db/sender-key-store";
import { MessageStore } from "@/lib/db/message-store";
import { GroupSenderKeyService } from "@/lib/session/group-sender-key-service";
import {
  GROUP_KEY_WAIT_UI_BOUND_MS,
} from "@/lib/session/group-sender-keys/delivery-key-rotation";
import {
  InMemorySealedSenderStore,
  SealedSenderService,
} from "@/lib/session/sealed-sender-service";
import { SyncOutgoingSender } from "@/lib/session/sync/outgoing-sender";
import { SqliteCliDatabase } from "@/lib/test/sqlite-cli-database";

type OutgoingSenderHost = ConstructorParameters<typeof SyncOutgoingSender>[0];

const G1 = "11111111-1111-4111-8111-111111111111";
const ALICE = "10000000-0000-4000-8000-000000000001";
const BOB = "20000000-0000-4000-8000-000000000002";
const DEV_ALICE = "90000000-0000-4000-8000-000000000001";
const DEV_BOB = "90000000-0000-4000-8000-000000000002";

function makeStack(args: {
  db?: SqliteCliDatabase;
  clock: () => number;
  sealedStore: SqlSealedSenderStore | InMemorySealedSenderStore;
  outboxStore: OutboxStore;
  messageStore: MessageStore;
  groupStore: GroupStore;
  sealedSendImpl: (groupId: string, body: unknown) => Promise<{ deliveredCount: number }>;
  identifiedSend: ReturnType<typeof vi.fn>;
  sealedConfigured?: boolean;
}) {
  const sealedApi = {
    updateGroupDeliveryAccess: async () => undefined,
    sendSealedGroupMessage: args.sealedSendImpl,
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
    lookupVerifiedDevice: async () => null,
    clock: args.clock,
  });
  // Stub trySealForDevice so tests focus on group delivery-key queueing vs sealed/identified routing.
  vi.spyOn(sealedSender as unknown as { trySealForDevice: () => Promise<unknown> }, "trySealForDevice").mockResolvedValue({
    sealedBase64: bytesToBase64(new Uint8Array(32).fill(7)),
    accessKeyBase64: null,
  });

  const gsk = new GroupSenderKeyService({
    store: new MemorySenderKeyStore(),
    groupStore: args.groupStore,
    groupsApi: { send: args.identifiedSend } as unknown as GroupsApi,
    localUserId: ALICE,
    localDeviceId: DEV_ALICE,
    clock: args.clock,
    distribute: async () => undefined,
    listMemberDevices: async () => [{ deviceId: DEV_BOB }],
  });
  gsk.setSealedSender(sealedSender, async () => [
    { userId: ALICE, deviceId: DEV_ALICE },
    { userId: BOB, deviceId: DEV_BOB },
  ]);

  const outgoing = new SyncOutgoingSender({
    clock: args.clock,
    messageStore: args.messageStore,
    outboxStore: args.outboxStore,
    groupStore: args.groupStore,
    identityStore: {
      getLocalIdentity: async () => ({
        userId: ALICE,
        deviceId: DEV_ALICE,
        username: "alice",
        registrationId: 1,
        identityKeyPublic: new Uint8Array(32),
      }),
    },
    getGroupSenderKeyService: () => gsk,
    getSealedSender: () => sealedSender,
    getDisappearing: () => null,
  } as unknown as OutgoingSenderHost);

  return { sealedSender, gsk, outgoing };
}

async function seedGroup(groupStore: GroupStore) {
  await groupStore.upsertGroup({
    id: G1,
    title: "Sec89",
    createdByUserId: ALICE,
    createdAt: 1000,
    membershipEpoch: 1,
    encryptedMetadata: null,
    myRole: "admin",
    lastMessagePreview: "",
    lastMessageAt: 0,
    unreadCount: 0,
  });
  await groupStore.upsertMember({
    groupId: G1,
    userId: ALICE,
    username: "alice",
    role: "admin",
    joinedAt: 1000,
    leftAt: null,
    authState: "member",
  });
  await groupStore.upsertMember({
    groupId: G1,
    userId: BOB,
    username: "bob",
    role: "member",
    joinedAt: 1000,
    leftAt: null,
    authState: "member",
  });
}

describe("SEC-89 durable waiting_for_group_key queue", () => {
  it("queues in SQLCipher while key is cleared, never sends identified, survives restart, and flushes sealed in order without duplicates", async () => {
    const db = new SqliteCliDatabase();
    await db.open();
    await new MigrationRunner().runMigrations(db);

    let now = 10_000;
    const clock = () => now;
    const groupStore = new GroupStore(db);
    await seedGroup(groupStore);
    const messageStore = new MessageStore(db);
    const identifiedSend = vi.fn(async () => ({ envelopeIds: ["bad-identified"] }));
    const sealedOrder: string[] = [];

    const sealedStore1 = new SqlSealedSenderStore(db, { clock });
    const outbox1 = new OutboxStore(db);
    const stack1 = makeStack({
      db,
      clock,
      sealedStore: sealedStore1,
      outboxStore: outbox1,
      messageStore,
      groupStore,
      identifiedSend,
      sealedSendImpl: async (_gid, body) => {
        const b = body as { accessKeyBase64: string | null };
        sealedOrder.push(b.accessKeyBase64 ?? "none");
        return { deliveredCount: 2 };
      },
    });

    // Simulate removal clearing the group delivery key at t = 10_000.
    await stack1.sealedSender.clearGroupDeliveryKey(G1, now);
    expect(await stack1.sealedSender.getGroupDeliveryKeyClearedAt(G1)).toBe(10_000);

    // Send 3 group messages during the cleared window.
    for (const txt of ["first", "second", "third"]) {
      now += 100;
      const p = await stack1.outgoing.prepareGroupOutgoingText(G1, txt);
      await stack1.outgoing.deliverGroupOutgoingText(p);
    }

    // Zero identified sends, zero sealed sends while key is cleared.
    expect(identifiedSend).not.toHaveBeenCalled();
    expect(sealedOrder).toHaveLength(0);

    // All 3 rows persisted durably in SQLite with status 'waiting_for_group_key'.
    const persisted = await outbox1.listWaitingForGroupKey(G1, now);
    expect(persisted.map((e) => e.plaintext)).toEqual(["first", "second", "third"]);
    expect(persisted.every((e) => e.status === "waiting_for_group_key")).toBe(true);
    // Generic group resender MUST ignore waiting rows.
    expect(await outbox1.listPendingGroupMetadata(now)).toEqual([]);

    // Past fallback+grace bound, messages stay queued (never downgraded) and surface waiting UI state.
    now = 10_000 + GROUP_KEY_WAIT_UI_BOUND_MS + 1;
    const waitCheck = await stack1.outgoing.flushWaitingForGroupKey(G1);
    expect(waitCheck).toEqual({ flushed: 0, waiting: 3 });
    expect(identifiedSend).not.toHaveBeenCalled();
    for (const row of persisted) {
      const m = await messageStore.getByClientId(row.clientMessageId);
      expect(m?.status).toBe("waiting_for_group_key");
    }

    // Simulate APP RESTART: brand-new SqlSealedSenderStore + OutboxStore + SyncOutgoingSender on same DB.
    const sealedStore2 = new SqlSealedSenderStore(db, { clock });
    const outbox2 = new OutboxStore(db);
    const flushedTexts: string[] = [];
    const stack2 = makeStack({
      db,
      clock,
      sealedStore: sealedStore2,
      outboxStore: outbox2,
      messageStore,
      groupStore,
      identifiedSend,
      sealedSendImpl: async (_gid, body) => {
        const b = body as { accessKeyBase64: string | null };
        sealedOrder.push(b.accessKeyBase64 ?? "none");
        flushedTexts.push(b.accessKeyBase64 ?? "");
        return { deliveredCount: 2 };
      },
    });
    // Cleared marker survived restart!
    expect(await stack2.sealedSender.getGroupDeliveryKeyClearedAt(G1)).toBe(10_000);

    // New valid rotated key arrives!
    const newKey = bytesToBase64(new Uint8Array(DELIVERY_ACCESS_KEY_BYTES).fill(0xcc));
    await stack2.sealedSender.rememberGroupDeliveryKey(G1, newKey, now + 1);
    expect(await stack2.sealedSender.getGroupDeliveryKeyClearedAt(G1)).toBeNull();

    // Concurrent flushes MUST deduplicate and send each message exactly once, sealed, in order.
    const [f1, f2] = await Promise.all([
      stack2.outgoing.flushWaitingForGroupKey(G1),
      stack2.outgoing.flushWaitingForGroupKey(G1),
    ]);
    expect(f1.flushed).toBe(3);
    expect(f2.flushed).toBe(3);
    expect(sealedOrder).toEqual([newKey, newKey, newKey]);
    expect(identifiedSend).not.toHaveBeenCalled();
    expect(await outbox2.listWaitingForGroupKey(G1, now)).toHaveLength(0);
    for (const row of persisted) {
      const m = await messageStore.getByClientId(row.clientMessageId);
      expect(m?.status).toBe("sent");
    }
  });

  it("queues without downgrading when server returns 401 on a group sealed send", async () => {
    const db = new SqliteCliDatabase();
    await db.open();
    await new MigrationRunner().runMigrations(db);
    const now = 20_000;
    const groupStore = new GroupStore(db);
    await seedGroup(groupStore);
    const messageStore = new MessageStore(db);
    const outbox = new OutboxStore(db);
    const sealedStore = new SqlSealedSenderStore(db, { clock: () => now });
    const identifiedSend = vi.fn(async () => ({ envelopeIds: ["should-never-happen"] }));
    const stack = makeStack({
      clock: () => now,
      sealedStore,
      outboxStore: outbox,
      messageStore,
      groupStore,
      identifiedSend,
      sealedSendImpl: async () => {
        throw new ApiError("Unauthorized", 401);
      },
    });
    const oldKey = bytesToBase64(new Uint8Array(DELIVERY_ACCESS_KEY_BYTES).fill(0x11));
    await stack.sealedSender.rememberGroupDeliveryKey(G1, oldKey, 100);

    const p = await stack.outgoing.prepareGroupOutgoingText(G1, "race-msg");
    await stack.outgoing.deliverGroupOutgoingText(p);

    expect(identifiedSend).not.toHaveBeenCalled();
    expect(await stack.sealedSender.getGroupDeliveryKeyClearedAt(G1)).toBe(now);
    const waiting = await outbox.listWaitingForGroupKey(G1, now);
    expect(waiting).toHaveLength(1);
    expect(waiting[0].plaintext).toBe("race-msg");
  });

  it("leaves groups unaffected when user settings disabled sealed sender", async () => {
    const db = new SqliteCliDatabase();
    await db.open();
    await new MigrationRunner().runMigrations(db);
    const now = 30_000;
    const groupStore = new GroupStore(db);
    await seedGroup(groupStore);
    const messageStore = new MessageStore(db);
    const outbox = new OutboxStore(db);
    const sealedStore = new InMemorySealedSenderStore();
    const identifiedSend = vi.fn(async () => ({ envelopeIds: ["env-ok"] }));
    const stack = makeStack({
      clock: () => now,
      sealedStore,
      outboxStore: outbox,
      messageStore,
      groupStore,
      identifiedSend,
      sealedConfigured: false,
      sealedSendImpl: async () => ({ deliveredCount: 0 }),
    });

    const p = await stack.outgoing.prepareGroupOutgoingText(G1, "plain-mode");
    await stack.outgoing.deliverGroupOutgoingText(p);

    expect(identifiedSend).toHaveBeenCalledTimes(1);
    expect(await outbox.listWaitingForGroupKey(G1, now)).toHaveLength(0);
  });
});
