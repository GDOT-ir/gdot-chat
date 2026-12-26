import { describe, expect, it, vi } from "vitest";
import type { GroupsApi } from "@/lib/api/groups-api";
import type { SealedSenderApi } from "@/lib/api/sealed-sender-api";
import { bytesToBase64 } from "@/lib/crypto/encoding";
import { GroupStore } from "@/lib/db/group-store";
import { MessageStore } from "@/lib/db/message-store";
import { MigrationRunner } from "@/lib/db/migration-runner";
import { OutboxStore } from "@/lib/db/outbox-store";
import { SqlSealedSenderStore } from "@/lib/db/sealed-sender-store";
import { MemorySenderKeyStore } from "@/lib/db/sender-key-store";
import { GroupSenderKeyService } from "@/lib/session/group-sender-key-service";
import { SealedSenderService } from "@/lib/session/sealed-sender-service";
import { SyncOutgoingSender } from "@/lib/session/sync/outgoing-sender";
import { SqliteCliDatabase } from "@/lib/test/sqlite-cli-database";

type OutgoingSenderHost = ConstructorParameters<typeof SyncOutgoingSender>[0];

const G1 = "11111111-1111-4111-8111-111111111194";
const ALICE = "10000000-0000-4000-8000-000000000001";
const BOB = "20000000-0000-4000-8000-000000000002";
const DEV_ALICE = "90000000-0000-4000-8000-000000000001";
const DEV_BOB = "90000000-0000-4000-8000-000000000002";

async function setup(opts: {
  targets: { userId: string; deviceId: string }[];
  sealedConfigured?: boolean;
  sendImpl: () => Promise<{ deliveredCount: number }>;
}) {
  const db = new SqliteCliDatabase();
  await db.open();
  await new MigrationRunner().runMigrations(db);
  let now = 10_000;
  const clock = () => now;
  const groupStore = new GroupStore(db);
  await groupStore.upsertGroup({ id: G1, title: "Sec94", createdByUserId: ALICE, createdAt: 1000, membershipEpoch: 1, encryptedMetadata: null, myRole: "admin", lastMessagePreview: "", lastMessageAt: 1000, unreadCount: 0 });
  await groupStore.upsertMember({ groupId: G1, userId: ALICE, username: "alice", role: "admin", joinedAt: 1000, leftAt: null, authState: "member" });
  await groupStore.upsertMember({ groupId: G1, userId: BOB, username: "bob", role: "member", joinedAt: 1000, leftAt: null, authState: "member" });

  const messageStore = new MessageStore(db);
  const outboxStore = new OutboxStore(db);
  const sealedStore = new SqlSealedSenderStore(db, { clock });
  const identifiedSend = vi.fn(async () => ({ envelopeIds: ["bad-identified"] }));
  const sealedSender = new SealedSenderService({
    api: { sendSealedGroupMessage: opts.sendImpl } as unknown as SealedSenderApi,
    store: sealedStore,
    getServerConfig: () => opts.sealedConfigured === false ? null : { serverId: "srv-1", senderCertPublicKey: "AAAA" },
    getLocalIdentity: async () => ({ userId: ALICE, deviceId: DEV_ALICE, identityPublicKey: new Uint8Array(32), identityPrivateKey: new Uint8Array(32) }),
    lookupVerifiedDevice: async () => null,
    clock,
  });
  vi.spyOn(sealedSender, "trySealForDevice").mockResolvedValue({
    sealedBase64: bytesToBase64(new Uint8Array(32).fill(5)),
    accessKeyBase64: null,
  });

  const gsk = new GroupSenderKeyService({
    store: new MemorySenderKeyStore(),
    groupStore,
    groupsApi: { send: identifiedSend } as unknown as GroupsApi,
    localUserId: ALICE,
    localDeviceId: DEV_ALICE,
    clock,
    distribute: async () => undefined,
    listMemberDevices: async () => [{ deviceId: DEV_BOB }],
  });
  let currentTargets = opts.targets;
  gsk.setSealedSender(sealedSender, async () => currentTargets);

  const outgoing = new SyncOutgoingSender({
    clock,
    messageStore,
    outboxStore,
    groupStore,
    identityStore: { getLocalIdentity: async () => ({ userId: ALICE, deviceId: DEV_ALICE, username: "alice", registrationId: 1, identityKeyPublic: new Uint8Array(32) }) },
    getGroupSenderKeyService: () => gsk,
    getSealedSender: () => sealedSender,
    getDisappearing: () => null,
  } as unknown as OutgoingSenderHost);

  return { db, messageStore, outboxStore, identifiedSend, outgoing, setNow: (v: number) => { now = v; }, setTargets: (t: { userId: string; deviceId: string }[]) => { currentTargets = t; } };
}

describe("SEC-94 no identified group fallback on non-401 or empty targets", () => {
  it("queues in waiting_for_group_key on empty targets and never calls groupsApi.send", async () => {
    const h = await setup({ targets: [], sendImpl: async () => ({ deliveredCount: 1 }) });
    const p = await h.outgoing.prepareGroupOutgoingText(G1, "empty-targets-msg");
    await h.outgoing.deliverGroupOutgoingText(p);
    expect(h.identifiedSend).not.toHaveBeenCalled();
    const queued = await h.outboxStore.listWaitingForGroupKey(G1, 10_000);
    expect(queued.map((q) => q.plaintext)).toEqual(["empty-targets-msg"]);
  });

  it("queues on non-401 network error, applies backoff, and flushes sealed once recovered", async () => {
    let fail = true;
    const h = await setup({
      targets: [{ userId: ALICE, deviceId: DEV_ALICE }, { userId: BOB, deviceId: DEV_BOB }],
      sendImpl: async () => {
        if (fail) throw new Error("503 service unavailable");
        return { deliveredCount: 2 };
      },
    });
    const p = await h.outgoing.prepareGroupOutgoingText(G1, "transient-group-msg");
    await h.outgoing.deliverGroupOutgoingText(p);
    expect(h.identifiedSend).not.toHaveBeenCalled();
    expect(await h.outboxStore.listWaitingForGroupKey(G1, 10_000)).toHaveLength(1);

    // Retry fails once -> schedules backoff (10s).
    const r1 = await h.outgoing.flushWaitingForGroupKey(G1);
    expect(r1).toEqual({ flushed: 0, waiting: 1 });
    // Before backoff window elapses, does not spin.
    fail = false;
    const rBackoff = await h.outgoing.flushWaitingForGroupKey(G1);
    expect(rBackoff).toEqual({ flushed: 0, waiting: 1 });

    // After backoff expires, flushes strictly sealed!
    h.setNow(21_000);
    const r2 = await h.outgoing.flushWaitingForGroupKey(G1);
    expect(r2).toEqual({ flushed: 1, waiting: 0 });
    expect(h.identifiedSend).not.toHaveBeenCalled();
    expect((await h.messageStore.getByClientId(p.clientId))?.status).toBe("sent");
  });

  it("calls groupsApi.send only when sealed sender is explicitly unconfigured", async () => {
    const h = await setup({ targets: [], sealedConfigured: false, sendImpl: async () => ({ deliveredCount: 0 }) });
    const p = await h.outgoing.prepareGroupOutgoingText(G1, "plain-group");
    await h.outgoing.deliverGroupOutgoingText(p);
    expect(h.identifiedSend).toHaveBeenCalledTimes(1);
    expect(await h.outboxStore.listWaitingForGroupKey(G1, 10_000)).toHaveLength(0);
  });
});
