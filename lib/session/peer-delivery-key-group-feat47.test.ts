/**
 * FEAT-47: Shared-group 1:1 peer_delivery_key exchange unit tests.
 */
import { describe, expect, it, vi } from "vitest";

import { bytesToBase64 } from "@/lib/crypto/encoding";
import { generateDeliveryAccessKey } from "@/lib/crypto/sealed-sender";
import { MemoryGroupStore } from "@/lib/db/group-store";
import { MemorySenderKeyStore } from "@/lib/db/sender-key-store";
import { GroupSenderKeyService } from "@/lib/session/group-sender-key-service";
import {
  parsePeerDeliveryKey,
  serializePeerDeliveryKey,
} from "@/lib/session/group-state-payload";
import {
  InMemorySealedSenderStore,
  SealedSenderService,
} from "@/lib/session/sealed-sender-service";
import { shareGroupStateWithDevice } from "@/lib/session/group-sender-keys/state-sync";
import type { GroupsApi } from "@/lib/api/groups-api";
import type { SealedSenderApi } from "@/lib/api/sealed-sender-api";

const G1 = "11111111-1111-4111-8111-111111111111";
const G2 = "22222222-2222-4222-8222-222222222222";
const ALICE = "10000000-0000-4000-8000-000000000001";
const BOB = "20000000-0000-4000-8000-000000000002";
const QUAR = "30000000-0000-4000-8000-000000000003";
const REMOVED = "40000000-0000-4000-8000-000000000004";

async function setupService(opts?: { blocked?: boolean }) {
  const groupStore = new MemoryGroupStore();
  await groupStore.upsertGroup({
    id: G1,
    title: "Team",
    createdByUserId: ALICE,
    createdAt: 1,
    membershipEpoch: 1,
    encryptedMetadata: null,
    myRole: "member",
    lastMessagePreview: "",
    lastMessageAt: 0,
    unreadCount: 0,
  });
  for (const m of [
    { userId: ALICE, username: "alice", leftAt: null, authState: "member" as const },
    { userId: BOB, username: "bob", leftAt: null, authState: "member" as const },
    { userId: QUAR, username: "quar", leftAt: null, authState: "quarantine" as const },
    { userId: REMOVED, username: "rem", leftAt: 50, authState: "member" as const },
  ]) {
    await groupStore.upsertMember({
      groupId: G1,
      userId: m.userId,
      username: m.username,
      role: "member",
      joinedAt: 1,
      leftAt: m.leftAt,
      authState: m.authState,
    });
  }

  const sealedStore = new InMemorySealedSenderStore();
  const sealed = new SealedSenderService({
    api: {} as SealedSenderApi,
    store: sealedStore,
    getServerConfig: () => null,
    getLocalIdentity: async () => null,
    lookupVerifiedDevice: async () => null,
  });

  const distributed: { recipientUserId: string; recipientDeviceId: string; plaintext: string }[] = [];
  const svc = new GroupSenderKeyService({
    store: new MemorySenderKeyStore(),
    groupStore,
    groupsApi: {} as GroupsApi,
    localUserId: ALICE,
    localDeviceId: "dev-alice",
    distribute: vi.fn(async (args) => {
      distributed.push(args);
    }),
    listMemberDevices: async () => [],
    isBlockedSender: opts?.blocked ? async () => true : async () => false,
    clock: () => 1_000,
  });
  svc.setSealedSender(sealed, async () => []);
  return { svc, sealed, groupStore, distributed };
}

describe("FEAT-47 peer_delivery_key wire format", () => {
  it("serializes and parses strict 16-byte peer_delivery_key payloads", () => {
    const dk = bytesToBase64(generateDeliveryAccessKey());
    const pt = serializePeerDeliveryKey({
      groupId: G1,
      userId: BOB,
      deviceId: "dev-bob",
      keyBase64: dk,
      updatedAt: 42,
    });
    expect(parsePeerDeliveryKey(pt)).toEqual({
      v: 1,
      t: "peer_delivery_key",
      groupId: G1,
      userId: BOB,
      deviceId: "dev-bob",
      keyBase64: dk,
      updatedAt: 42,
    });
    expect(
      parsePeerDeliveryKey(
        JSON.stringify({ v: 1, t: "peer_delivery_key", groupId: G1, userId: BOB, deviceId: "dev-bob", keyBase64: bytesToBase64(new Uint8Array(15)), updatedAt: 42 }),
      ),
    ).toBeNull();
    expect(
      parsePeerDeliveryKey(
        JSON.stringify({ v: 1, t: "peer_delivery_key", groupId: G1, userId: BOB, deviceId: "dev-bob", keyBase64: dk, updatedAt: 0 }),
      ),
    ).toBeNull();
  });
});

describe("FEAT-47 shared-group peer_delivery_key ingest & sharing", () => {
  it("accepts active member own key with newest-wins and rejects spoofing, quarantined, removed, blocked, and cross-group", async () => {
    const { svc, sealed } = await setupService();
    const bobDk1 = bytesToBase64(generateDeliveryAccessKey());
    const bobDk2 = bytesToBase64(generateDeliveryAccessKey());

    const makePt = (userId: string, deviceId: string, dk: string, updatedAt: number, groupId = G1) =>
      serializePeerDeliveryKey({ groupId, userId, deviceId, keyBase64: dk, updatedAt });

    expect(await svc.ingestControlPlaintextDetailed(makePt(BOB, "dev-bob", bobDk1, 10))).toEqual({
      consumed: true,
      kind: "peer_delivery_key",
      accepted: false,
      reason: "no_context",
    });

    expect(
      await svc.ingestControlPlaintextDetailed(makePt(BOB, "dev-bob", bobDk1, 10), {
        senderUserId: BOB,
        senderDeviceId: "dev-bob",
        channel: "group",
        groupId: G2,
      }),
    ).toEqual({ consumed: true, kind: "peer_delivery_key", accepted: false, reason: "group_mismatch" });

    expect(
      await svc.ingestControlPlaintextDetailed(makePt(ALICE, "dev-other", bobDk1, 10), {
        senderUserId: BOB,
        senderDeviceId: "dev-bob",
        channel: "group",
        groupId: G1,
      }),
    ).toEqual({ consumed: true, kind: "peer_delivery_key", accepted: false, reason: "sender_mismatch" });

    expect(
      await svc.ingestControlPlaintextDetailed(makePt(QUAR, "dev-q", bobDk1, 10), {
        senderUserId: QUAR,
        senderDeviceId: "dev-q",
        channel: "group",
        groupId: G1,
      }),
    ).toEqual({ consumed: true, kind: "peer_delivery_key", accepted: false, reason: "sender_quarantined" });

    expect(
      await svc.ingestControlPlaintextDetailed(makePt(REMOVED, "dev-r", bobDk1, 10), {
        senderUserId: REMOVED,
        senderDeviceId: "dev-r",
        channel: "group",
        groupId: G1,
      }),
    ).toEqual({ consumed: true, kind: "peer_delivery_key", accepted: false, reason: "sender_not_member" });

    expect(
      await svc.ingestControlPlaintextDetailed(makePt(BOB, "dev-bob", bobDk1, 10), {
        senderUserId: BOB,
        senderDeviceId: "dev-bob",
        channel: "group",
        groupId: G1,
      }),
    ).toEqual({ consumed: true, kind: "peer_delivery_key", accepted: true });
    expect(await sealed.getPeerDeliveryKey("dev-bob")).toBe(bobDk1);

    expect(
      await svc.ingestControlPlaintextDetailed(makePt(BOB, "dev-bob", bobDk2, 10), {
        senderUserId: BOB,
        senderDeviceId: "dev-bob",
        channel: "group",
        groupId: G1,
      }),
    ).toEqual({ consumed: true, kind: "peer_delivery_key", accepted: false, reason: "stale_update" });
    expect(await sealed.getPeerDeliveryKey("dev-bob")).toBe(bobDk1);

    expect(
      await svc.ingestControlPlaintextDetailed(makePt(BOB, "dev-bob", bobDk2, 20), {
        senderUserId: BOB,
        senderDeviceId: "dev-bob",
        channel: "group",
        groupId: G1,
      }),
    ).toEqual({ consumed: true, kind: "peer_delivery_key", accepted: true });
    expect(await sealed.getPeerDeliveryKey("dev-bob")).toBe(bobDk2);

    const blockedSetup = await setupService({ blocked: true });
    expect(
      await blockedSetup.svc.ingestControlPlaintextDetailed(makePt(BOB, "dev-bob", bobDk1, 30), {
        senderUserId: BOB,
        senderDeviceId: "dev-bob",
        channel: "group",
        groupId: G1,
      }),
    ).toEqual({ consumed: true, kind: "peer_delivery_key", accepted: false, reason: "sender_blocked" });
  });

  it("rotateDeliveryAccessKey automatically triggers onOwnDeliveryKeyRotated to broadcast to shared groups", async () => {
    const { svc, sealed } = await setupService();
    const broadcastSpy = vi.spyOn(svc, "broadcastOwnPeerDeliveryKeyToAllGroups").mockResolvedValue(undefined);
    const pushOwnSpy = vi.fn(async (_freshKey: string) => 1);
    sealed.setOnOwnDeliveryKeyRotated((freshKey) => {
      void svc.broadcastOwnPeerDeliveryKeyToAllGroups();
      void pushOwnSpy(freshKey);
    });
    const rotated = await sealed.rotateDeliveryAccessKey();
    expect(typeof rotated).toBe("string");
    expect(broadcastSpy).toHaveBeenCalledTimes(1);
    expect(pushOwnSpy).toHaveBeenCalledWith(rotated);
  });

  it("shares peer_delivery_key only with active non-quarantined members during onboarding", async () => {
    const { svc, distributed } = await setupService();
    const host = (svc as unknown as { host: Parameters<typeof shareGroupStateWithDevice>[0] }).host;

    await shareGroupStateWithDevice(host, G1, BOB, "dev-bob");
    expect(distributed.some((d) => d.recipientUserId === BOB && parsePeerDeliveryKey(d.plaintext) !== null)).toBe(true);

    distributed.length = 0;
    await shareGroupStateWithDevice(host, G1, QUAR, "dev-q");
    expect(distributed.some((d) => parsePeerDeliveryKey(d.plaintext) !== null)).toBe(false);

    distributed.length = 0;
    await shareGroupStateWithDevice(host, G1, REMOVED, "dev-r");
    expect(distributed.some((d) => parsePeerDeliveryKey(d.plaintext) !== null)).toBe(false);
  });
});
