import { signTestBytes } from "@/lib/test/sign-test-helper";
import { describe, expect, it, vi } from "vitest";
import { bytesToBase64 } from "@/lib/crypto/encoding";
import {
  DELIVERY_ACCESS_KEY_BYTES,
  generateDeliveryAccessKey,
  hashDeliveryAccessKey,
} from "@/lib/crypto/sealed-sender";
import { MemoryGroupStore } from "@/lib/db/group-store";
import { MemorySenderKeyStore } from "@/lib/db/sender-key-store";
import {
  encodeMembershipBody,
  membershipHash,
  type MembershipBody,
} from "@/lib/identity/group-membership";
import { GroupSenderKeyService } from "@/lib/session/group-sender-key-service";
import {
  DEFAULT_ADMIN_ROTATION_FALLBACK_MS,
  electGroupKeyRotator,
} from "@/lib/session/group-sender-keys/delivery-key-rotation";
import {
  parseGroupDeliveryKey,
  serializeGroupDeliveryKey,
} from "@/lib/session/group-state-payload";
import { GroupSyncService } from "@/lib/session/group-sync-service";
import {
  InMemorySealedSenderStore,
  SealedSenderService,
} from "@/lib/session/sealed-sender-service";
import type { GroupsApi } from "@/lib/api/groups-api";
import type { SealedSenderApi } from "@/lib/api/sealed-sender-api";

const G1 = "11111111-1111-4111-8111-111111111111";
const ADMIN_A = "10000000-0000-4000-8000-000000000001";
const ADMIN_B = "20000000-0000-4000-8000-000000000002";
const MEMBER_C = "30000000-0000-4000-8000-000000000003";
const REMOVED_D = "40000000-0000-4000-8000-000000000004";
const QUAR_E = "50000000-0000-4000-8000-000000000005";

async function seedChain(
  groupStore: MemoryGroupStore,
  groupId: string,
  members: { userId: string; role: "admin" | "member"; active?: boolean; quarantine?: boolean }[],
  epoch = 1,
) {
  await groupStore.upsertGroup({
    id: groupId,
    title: "Test",
    createdByUserId: ADMIN_A, createdAt: 1000,
    membershipEpoch: epoch,
    encryptedMetadata: null,
    myRole: "admin",
    lastMessagePreview: "",
    lastMessageAt: 0,
    unreadCount: 0,
  });
  for (const m of members) {
    await groupStore.upsertMember({
      groupId,
      userId: m.userId,
      username: m.userId.slice(0, 8),
      role: m.role,
      joinedAt: 1000,
      leftAt: m.active === false ? 2000 : null,
      authState: m.quarantine ? "quarantine" : "member",
    });
  }
  const active = members.filter((m) => m.active !== false);
  const body: MembershipBody = {
    groupId,
    epoch: 1,
    prevHash: new Uint8Array(32),
    op: "genesis",
    signerUserId: ADMIN_A,
    signerDeviceId: "90000000-0000-4000-8000-000000000001",
    signerListVersion: 1,
    members: active.map((m) => ({ userId: m.userId, role: m.role, mik: new Uint8Array(32).fill(1) })),
  };
  await groupStore.appendMembershipOps?.(groupId, [{
    epoch: 1,
    body: encodeMembershipBody(body),
    signature: signTestBytes("sec89-admin-a", encodeMembershipBody(body)),
    signerUserId: ADMIN_A,
    signerDeviceId: "90000000-0000-4000-8000-000000000001",
  }]);
  return membershipHash(encodeMembershipBody(body));
}

function makeHarness(localUserId: string, clockFn = () => 10_000) {
  const groupStore = new MemoryGroupStore();
  const store = new MemorySenderKeyStore();
  const sealedStore = new InMemorySealedSenderStore();
  const publishedHashes: { groupId: string; hashB64: string | null }[] = [];
  const distributed: { recipientUserId: string; recipientDeviceId: string; plaintext: string }[] = [];
  const events: { kind: string; reason: string }[] = [];

  const sealedApi = {
    updateGroupDeliveryAccess: async (groupId: string, hashB64: string | null) => {
      publishedHashes.push({ groupId, hashB64 });
    },
    sendSealedGroupMessage: async () => ({ deliveredCount: 1 }),
  } as unknown as SealedSenderApi;

  const sealedSender = new SealedSenderService({
    api: sealedApi,
    store: sealedStore,
    getServerConfig: () => ({ serverId: "srv-1", senderCertPublicKey: "AAAA" }),
    getLocalIdentity: async () => ({
      userId: localUserId,
      deviceId: "dev-local",
      identityPublicKey: new Uint8Array(32),
      identityPrivateKey: new Uint8Array(32),
    }),
    lookupVerifiedDevice: async () => null,
    clock: clockFn,
  });

  const svc = new GroupSenderKeyService({
    store,
    groupStore,
    groupsApi: {} as GroupsApi,
    localUserId,
    localDeviceId: "dev-local",
    clock: clockFn,
    distribute: async (args) => {
      distributed.push(args);
    },
    listMemberDevices: async (uid) => [{ deviceId: "dev-" + uid.slice(0, 4) }],
    logSecurityEvent: (ev) => {
      events.push({ kind: ev.kind, reason: ev.reason });
    },
  });
  svc.setSealedSender(sealedSender, async () => []);

  return { svc, groupStore, sealedStore, sealedSender, publishedHashes, distributed, events };
}

describe("SEC-89 group delivery-access-key rotation", () => {
  it("serializes and parses strict 16-byte group_delivery_key payloads", () => {
    const key = bytesToBase64(generateDeliveryAccessKey());
    const wire = serializeGroupDeliveryKey({ groupId: G1, keyBase64: key, updatedAt: 1234 });
    expect(parseGroupDeliveryKey(wire)).toEqual({
      v: 1,
      t: "group_delivery_key",
      groupId: G1,
      keyBase64: key,
      updatedAt: 1234,
    });
    expect(parseGroupDeliveryKey(JSON.stringify({ v: 1, t: "group_delivery_key", groupId: G1, keyBase64: bytesToBase64(new Uint8Array(15)), updatedAt: 1 }))).toBeNull();
    expect(parseGroupDeliveryKey(JSON.stringify({ v: 1, t: "group_delivery_key", groupId: G1, keyBase64: "!!!bad!!!", updatedAt: 1 }))).toBeNull();
    expect(parseGroupDeliveryKey(JSON.stringify({ v: 1, t: "group_delivery_key", groupId: G1, keyBase64: key, updatedAt: 0 }))).toBeNull();
  });

  it("elects the lowest active admin deterministically and falls back when primary is offline", () => {
    expect(electGroupKeyRotator([ADMIN_B, ADMIN_A])).toBe(ADMIN_A);
    const now = 1_000_000;
    const offline = new Map<string, number>([
      [ADMIN_A, now - DEFAULT_ADMIN_ROTATION_FALLBACK_MS],
      [ADMIN_B, now - 10_000],
    ]);
    expect(electGroupKeyRotator([ADMIN_A, ADMIN_B], { lastSeenAtByUserId: offline, nowMs: now })).toBe(ADMIN_B);
    // If all admins are offline, fall back to lowest admin so rotation never stalls.
    const allOffline = new Map<string, number>([
      [ADMIN_A, now - DEFAULT_ADMIN_ROTATION_FALLBACK_MS - 1],
      [ADMIN_B, now - DEFAULT_ADMIN_ROTATION_FALLBACK_MS - 1],
    ]);
    expect(electGroupKeyRotator([ADMIN_A, ADMIN_B], { lastSeenAtByUserId: allOffline, nowMs: now })).toBe(ADMIN_A);
  });

  it("clears old key, rotates once (deduped), updates home server hash, and never sends new key to removed or quarantined members", async () => {
    const h = makeHarness(ADMIN_A, () => 50_000);
    await seedChain(h.groupStore, G1, [
      { userId: ADMIN_A, role: "admin" },
      { userId: ADMIN_B, role: "admin" },
      { userId: MEMBER_C, role: "member" },
      { userId: REMOVED_D, role: "member", active: false },
      { userId: QUAR_E, role: "member", quarantine: true },
    ]);
    const oldKey = bytesToBase64(new Uint8Array(DELIVERY_ACCESS_KEY_BYTES).fill(0x11));
    await h.sealedSender.rememberGroupDeliveryKey(G1, oldKey, 100);

    const k1 = new Uint8Array(DELIVERY_ACCESS_KEY_BYTES).fill(0xaa);
    const [r1, r2] = await Promise.all([
      h.svc.rotateGroupDeliveryKeyOnRemoval(G1, [REMOVED_D], 2, { generateKey: () => k1, scheduleFallback: false }),
      h.svc.rotateGroupDeliveryKeyOnRemoval(G1, [REMOVED_D], 2, { generateKey: () => k1, scheduleFallback: false }),
    ]);

    expect([r1.status, r2.status].sort()).toEqual(["deduped", "rotated"]);
    expect(h.publishedHashes).toHaveLength(1);
    expect(h.publishedHashes[0].hashB64).toBe(bytesToBase64(hashDeliveryAccessKey(k1)));
    expect(await h.sealedSender.getGroupDeliveryKey(G1)).toBe(bytesToBase64(k1));

    const recipients = h.distributed.map((d) => d.recipientUserId).sort();
    expect(recipients).toEqual([ADMIN_B, MEMBER_C].sort());
    expect(recipients).not.toContain(REMOVED_D);
    expect(recipients).not.toContain(QUAR_E);
  });

  it("non-elected admin clears old key immediately and waits for fallback unless forced", async () => {
    const h = makeHarness(ADMIN_B, () => 60_000);
    await seedChain(h.groupStore, G1, [
      { userId: ADMIN_A, role: "admin" },
      { userId: ADMIN_B, role: "admin" },
      { userId: MEMBER_C, role: "member" },
    ]);
    const oldKey = bytesToBase64(new Uint8Array(DELIVERY_ACCESS_KEY_BYTES).fill(0x22));
    await h.sealedSender.rememberGroupDeliveryKey(G1, oldKey, 100);

    const waitRes = await h.svc.rotateGroupDeliveryKeyOnRemoval(G1, [REMOVED_D], 2, { scheduleFallback: false });
    expect(waitRes.status).toBe("not_elected");
    expect(await h.sealedSender.getGroupDeliveryKey(G1)).toBeNull();
    expect(h.publishedHashes).toHaveLength(0);

    // Fallback takeover rotates and distributes.
    const k2 = new Uint8Array(DELIVERY_ACCESS_KEY_BYTES).fill(0xbb);
    const takeRes = await h.svc.rotateGroupDeliveryKeyOnRemoval(G1, [REMOVED_D], 2, {
      forceTakeover: true,
      scheduleFallback: false,
      generateKey: () => k2,
    });
    expect(takeRes.status).toBe("rotated");
    expect(await h.sealedSender.getGroupDeliveryKey(G1)).toBe(bytesToBase64(k2));
    expect(h.distributed.map((d) => d.recipientUserId)).toContain(MEMBER_C);
  });

  it("rejects incoming key from non-admin, rejects stale updatedAt (newest wins), and removed member never accepts", async () => {
    const h = makeHarness(MEMBER_C, () => 70_000);
    await seedChain(h.groupStore, G1, [
      { userId: ADMIN_A, role: "admin" },
      { userId: MEMBER_C, role: "member" },
      { userId: QUAR_E, role: "member", quarantine: true },
    ] as { userId: string; role: "admin" | "member"; quarantine?: boolean }[]);
    const key1 = bytesToBase64(new Uint8Array(DELIVERY_ACCESS_KEY_BYTES).fill(0x33));
    const key2 = bytesToBase64(new Uint8Array(DELIVERY_ACCESS_KEY_BYTES).fill(0x44));
    const key3 = bytesToBase64(new Uint8Array(DELIVERY_ACCESS_KEY_BYTES).fill(0x55));

    // Non-admin sender rejected
    const bad = await h.svc.ingestControlPlaintextDetailed(
      serializeGroupDeliveryKey({ groupId: G1, keyBase64: key1, updatedAt: 500 }),
      { senderUserId: MEMBER_C, senderDeviceId: "dev-c", channel: "direct" },
    );
    expect(bad).toEqual({ consumed: true, kind: "group_delivery_key", accepted: false, reason: "not_admin" });

    // Valid admin update accepted
    const ok1 = await h.svc.ingestControlPlaintextDetailed(
      serializeGroupDeliveryKey({ groupId: G1, keyBase64: key2, updatedAt: 600 }),
      { senderUserId: ADMIN_A, senderDeviceId: "dev-a", channel: "direct" },
    );
    expect(ok1).toEqual({ consumed: true, kind: "group_delivery_key", accepted: true });
    expect(await h.sealedSender.getGroupDeliveryKey(G1)).toBe(key2);

    // Equal or older updatedAt rejected (newest wins)
    const stale = await h.svc.ingestControlPlaintextDetailed(
      serializeGroupDeliveryKey({ groupId: G1, keyBase64: key1, updatedAt: 600 }),
      { senderUserId: ADMIN_A, senderDeviceId: "dev-a", channel: "direct" },
    );
    expect(stale).toEqual({ consumed: true, kind: "group_delivery_key", accepted: false, reason: "stale_update" });
    expect(await h.sealedSender.getGroupDeliveryKey(G1)).toBe(key2);

    // Newer updatedAt wins
    const ok2 = await h.svc.ingestControlPlaintextDetailed(
      serializeGroupDeliveryKey({ groupId: G1, keyBase64: key3, updatedAt: 700 }),
      { senderUserId: ADMIN_A, senderDeviceId: "dev-a", channel: "direct" },
    );
    expect(ok2).toEqual({ consumed: true, kind: "group_delivery_key", accepted: true });
    expect(await h.sealedSender.getGroupDeliveryKey(G1)).toBe(key3);

    // Removed member rejects incoming key even from verified active admin
    const removedH = makeHarness(REMOVED_D, () => 80_000);
    await seedChain(removedH.groupStore, G1, [
      { userId: ADMIN_A, role: "admin" },
      { userId: REMOVED_D, role: "member", active: false },
    ]);
    const rejectedSelf = await removedH.svc.ingestControlPlaintextDetailed(
      serializeGroupDeliveryKey({ groupId: G1, keyBase64: key3, updatedAt: 800 }),
      { senderUserId: ADMIN_A, senderDeviceId: "dev-a", channel: "direct" },
    );
    expect(rejectedSelf).toEqual({ consumed: true, kind: "group_delivery_key", accepted: false, reason: "self_not_member" });
    expect(await removedH.sealedSender.getGroupDeliveryKey(G1)).toBeNull();
  });

  it("GroupSyncService wires member removal to rotateGroupDeliveryKeyOnRemoval while keeping 1:1 untouched", async () => {
    const groupStore = new MemoryGroupStore();
    await groupStore.upsertGroup({ id: G1, title: "Sync", createdByUserId: ADMIN_A, createdAt: 100, encryptedMetadata: null, myRole: "admin", lastMessagePreview: "", lastMessageAt: 0, unreadCount: 0 });
    await groupStore.upsertMember({ groupId: G1, userId: ADMIN_A, username: "alice", role: "admin", joinedAt: 100, leftAt: null });
    await groupStore.upsertMember({ groupId: G1, userId: REMOVED_D, username: "dave", role: "member", joinedAt: 100, leftAt: null });

    const rotateDelivery = vi.fn(async () => ({ status: "rotated" }));
    const sync = new GroupSyncService({
      groupsApi: {
        listMine: async () => ({ items: [], nextCursor: null }),
        listMembers: async () => [{ userId: ADMIN_A, username: "alice", role: "admin", joinedAt: new Date(100).toISOString(), leftAt: null }],
      },
      groupStore,
      senderKeys: {
        distributeOwnKey: async () => undefined,
        rotateOwnSenderKey: async () => undefined,
        rotateGroupDeliveryKeyOnRemoval: rotateDelivery,
        shareOwnKeyWithUser: async () => undefined,
        requestCatchUp: async () => undefined,
      },
      localUserId: () => ADMIN_A,
    });
    const res = await sync.syncGroup(G1);
    expect(res.removed).toEqual([REMOVED_D]);
    expect(rotateDelivery).toHaveBeenCalledWith(G1, [REMOVED_D], 0);
  });
});
