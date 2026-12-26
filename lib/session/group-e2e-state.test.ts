import { signTestBytes } from "@/lib/test/sign-test-helper";
import { describe, expect, it, vi } from "vitest";
import { MemoryGroupStore } from "@/lib/db/group-store";
import { MigrationRunner } from "@/lib/db/migration-runner";
import { MIGRATION_040_SQL } from "@/lib/db/migrations/040-group-e2e-state";
import {
  encodeMembershipBody,
  membershipHash,
  type MembershipBody,
} from "@/lib/identity/group-membership";
import {
  GroupMemberKtVerifier,
  KT_VERIFY_MAX_PER_WINDOW,
  resolveGroupMemberDisplay,
} from "@/lib/session/group-member-display";
import { GroupSenderKeyService } from "@/lib/session/group-sender-key-service";
import { GroupSyncService } from "@/lib/session/group-sync-service";
import {
  GROUP_TITLE_MAX_CHARS,
  isPlaceholderUsername,
  parseGroupMetadata,
  parseMemberProfile,
  sanitizeGroupTitle,
  serializeGroupMetadata,
  serializeMemberProfile,
} from "@/lib/session/group-state-payload";
import { MemorySenderKeyStore } from "@/lib/db/sender-key-store";
import { SqliteCliDatabase } from "@/lib/test/sqlite-cli-database";
import type { GroupsApi } from "@/lib/api/groups-api";

const G1 = "11111111-1111-4111-8111-111111111111";
const G2 = "22222222-2222-4222-8222-222222222222";
const ALICE = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const BOB = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const CAROL = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const MALLORY = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";

function makeSvc(opts?: { clock?: () => number; groupStore?: MemoryGroupStore; localUserId?: string; localUsername?: string }) {
  const groupStore = opts?.groupStore ?? new MemoryGroupStore();
  const store = new MemorySenderKeyStore();
  const distributed: { recipientUserId: string; recipientDeviceId: string; plaintext: string }[] = [];
  const sentGroup: string[] = [];
  const groupsApi = {
    send: async (_gid: string, _body: unknown) => {
      sentGroup.push(JSON.stringify(_body));
      return { envelopeIds: ["env-1"] };
    },
  } as unknown as GroupsApi;
  const svc = new GroupSenderKeyService({
    store,
    groupStore,
    groupsApi,
    localUserId: opts?.localUserId ?? BOB,
    localDeviceId: "dev-local",
    clock: opts?.clock ?? (() => 10_000),
    localUsername: opts?.localUsername ? async () => opts.localUsername! : undefined,
    distribute: async (args) => {
      distributed.push(args);
    },
    listMemberDevices: async () => [{ deviceId: "dev-peer" }],
  });
  return { svc, groupStore, store, distributed, sentGroup };
}

describe("group-state-payload codec & validation", () => {
  it("validates and normalizes member_profile", () => {
    const wire = serializeMemberProfile({
      groupId: G1,
      userId: ALICE,
      username: "  Alice_42 ",
      serverDomain: "SERVER-A.EXAMPLE",
      updatedAt: 1000,
    });
    const parsed = parseMemberProfile(wire);
    expect(parsed).toEqual({
      v: 1,
      t: "member_profile",
      groupId: G1,
      userId: ALICE,
      username: "alice_42",
      serverDomain: "server-a.example",
      updatedAt: 1000,
    });
    expect(parseMemberProfile(JSON.stringify({ v: 1, t: "member_profile", groupId: G1, userId: ALICE, username: "аlice", updatedAt: 1 }))).toBeNull();
    expect(parseMemberProfile(JSON.stringify({ v: 1, t: "member_profile", groupId: G1, userId: ALICE, username: "ab", updatedAt: 1 }))).toBeNull();
    expect(parseMemberProfile(JSON.stringify({ v: 1, t: "member_profile", groupId: G1, userId: ALICE, username: "alice", updatedAt: 0 }))).toBeNull();
  });

  it("sanitizes group_metadata and enforces length caps", () => {
    expect(sanitizeGroupTitle("  Secret\u0007  Team \n Alpha  ")).toBe("Secret Team Alpha");
    expect(sanitizeGroupTitle("   ")).toBeNull();
    expect(sanitizeGroupTitle("x".repeat(GROUP_TITLE_MAX_CHARS + 1))).toBeNull();
    const wire = serializeGroupMetadata({ groupId: G1, name: " Core Devs ", updatedAt: 2000 });
    expect(parseGroupMetadata(wire)).toEqual({
      v: 1,
      t: "group_metadata",
      groupId: G1,
      name: "Core Devs",
      updatedAt: 2000,
    });
  });

  it("detects placeholder usernames", () => {
    expect(isPlaceholderUsername("", BOB)).toBe(true);
    expect(isPlaceholderUsername(BOB.slice(0, 8), BOB)).toBe(true);
    expect(isPlaceholderUsername("bbbbbbbb@srv-b.example", BOB)).toBe(true);
    expect(isPlaceholderUsername("bob_real", BOB)).toBe(false);
  });
});

describe("E2EE member_profile and group_metadata security rules", () => {
  it("rejects admin spoofing another member's member_profile", async () => {
    const { svc, groupStore } = makeSvc({ localUserId: CAROL });
    await groupStore.upsertGroup({ id: G1, encryptedMetadata: null, createdByUserId: ALICE, createdAt: 1, myRole: "member", lastMessagePreview: "", lastMessageAt: 0, unreadCount: 0 });
    await groupStore.upsertMember({ groupId: G1, userId: ALICE, username: "alice", role: "admin", joinedAt: 1, leftAt: null, authState: "member" });
    await groupStore.upsertMember({ groupId: G1, userId: BOB, username: "bbbbbbbb", role: "member", joinedAt: 1, leftAt: null, authState: "member" });
    await groupStore.upsertMember({ groupId: G1, userId: CAROL, username: "carol", role: "member", joinedAt: 1, leftAt: null, authState: "member" });

    const spoof = serializeMemberProfile({ groupId: G1, userId: BOB, username: "evil_bob", updatedAt: 500 });
    const out = await svc.ingestControlPlaintextDetailed(spoof, { senderUserId: ALICE, senderDeviceId: "10000000-0000-4000-8000-00000000000a", channel: "group", groupId: G1 });
    expect(out).toMatchObject({ consumed: true, kind: "member_profile", accepted: false, reason: "sender_mismatch" });
    const bobRow = (await groupStore.listMembers(G1, false)).find((m) => m.userId === BOB);
    expect(bobRow?.username).toBe("bbbbbbbb");
  });

  it("rejects non-admin group_metadata rename and accepts signed-chain admin rename", async () => {
    const { svc, groupStore } = makeSvc({ localUserId: CAROL });
    await groupStore.upsertGroup({ id: G1, encryptedMetadata: null, createdByUserId: ALICE, createdAt: 1, myRole: "member", lastMessagePreview: "", lastMessageAt: 0, unreadCount: 0 });
    await groupStore.upsertMember({ groupId: G1, userId: ALICE, username: "alice", role: "admin", joinedAt: 1, leftAt: null, authState: "member" });
    await groupStore.upsertMember({ groupId: G1, userId: BOB, username: "bob", role: "member", joinedAt: 1, leftAt: null, authState: "member" });
    await groupStore.upsertMember({ groupId: G1, userId: CAROL, username: "carol", role: "member", joinedAt: 1, leftAt: null, authState: "member" });

    // Append real genesis chain where Alice is admin and Bob is member.
    const genesisBody: MembershipBody = {
      groupId: G1,
      epoch: 1,
      prevHash: new Uint8Array(32),
      op: "genesis",
      signerUserId: ALICE,
      signerDeviceId: "10000000-0000-4000-8000-00000000000a",
      signerListVersion: 1,
      members: [
        { userId: ALICE, role: "admin", mik: new Uint8Array(32).fill(1), serverDomain: "a.test" },
        { userId: BOB, role: "member", mik: new Uint8Array(32).fill(2), serverDomain: "b.test" },
        { userId: CAROL, role: "member", mik: new Uint8Array(32).fill(3), serverDomain: "a.test" },
      ],
    };
    const encoded = encodeMembershipBody(genesisBody);
    await groupStore.appendMembershipOps(G1, [
      { epoch: 1, body: encoded, signature: signTestBytes("group-e2e-op", encoded), signerUserId: ALICE, signerDeviceId: "10000000-0000-4000-8000-00000000000a" },
    ]);
    expect(membershipHash(encoded).length).toBe(32);

    // Bob (non-admin) tries to rename → rejected.
    const bobRename = serializeGroupMetadata({ groupId: G1, name: "Hacked", updatedAt: 100 });
    expect(await svc.ingestControlPlaintextDetailed(bobRename, { senderUserId: BOB, senderDeviceId: "20000000-0000-4000-8000-00000000000b", channel: "group", groupId: G1 }))
      .toMatchObject({ consumed: true, kind: "group_metadata", accepted: false, reason: "not_admin" });

    // Alice (chain admin) sets title → accepted.
    const aliceTitle = serializeGroupMetadata({ groupId: G1, name: "Real Group", updatedAt: 200 });
    expect(await svc.ingestControlPlaintextDetailed(aliceTitle, { senderUserId: ALICE, senderDeviceId: "10000000-0000-4000-8000-00000000000a", channel: "group", groupId: G1 }))
      .toMatchObject({ consumed: true, kind: "group_metadata", accepted: true });
    expect((await groupStore.getGroup(G1))?.title).toBe("Real Group");

    // Older replay from Alice → rejected as stale_update.
    const stale = serializeGroupMetadata({ groupId: G1, name: "Old Title", updatedAt: 150 });
    expect(await svc.ingestControlPlaintextDetailed(stale, { senderUserId: ALICE, senderDeviceId: "10000000-0000-4000-8000-00000000000a", channel: "group", groupId: G1 }))
      .toMatchObject({ consumed: true, kind: "group_metadata", accepted: false, reason: "stale_update" });
    expect((await groupStore.getGroup(G1))?.title).toBe("Real Group");

    // Cross-group replay → rejected as group_mismatch.
    expect(await svc.ingestControlPlaintextDetailed(
      serializeGroupMetadata({ groupId: G1, name: "Cross", updatedAt: 999 }),
      { senderUserId: ALICE, senderDeviceId: "10000000-0000-4000-8000-00000000000a", channel: "group", groupId: G2 },
    )).toMatchObject({ consumed: true, kind: "group_metadata", accepted: false, reason: "group_mismatch" });
  });

  it("rejects quarantined sender for both member_profile and group_metadata", async () => {
    const { svc, groupStore } = makeSvc({ localUserId: ALICE });
    await groupStore.upsertGroup({ id: G1, encryptedMetadata: null, createdByUserId: ALICE, createdAt: 1, myRole: "admin", lastMessagePreview: "", lastMessageAt: 0, unreadCount: 0 });
    await groupStore.upsertMember({ groupId: G1, userId: ALICE, username: "alice", role: "admin", joinedAt: 1, leftAt: null, authState: "member" });
    await groupStore.upsertMember({ groupId: G1, userId: MALLORY, username: "mallory", role: "admin", joinedAt: 1, leftAt: null, authState: "quarantine" });

    expect(await svc.ingestControlPlaintextDetailed(
      serializeMemberProfile({ groupId: G1, userId: MALLORY, username: "fake_name", updatedAt: 100 }),
      { senderUserId: MALLORY, senderDeviceId: "dev-m", channel: "direct" },
    )).toMatchObject({ accepted: false, reason: "sender_quarantined" });

    expect(await svc.ingestControlPlaintextDetailed(
      serializeGroupMetadata({ groupId: G1, name: "Hijack", updatedAt: 100 }),
      { senderUserId: MALLORY, senderDeviceId: "dev-m", channel: "direct" },
    )).toMatchObject({ accepted: false, reason: "sender_quarantined" });
  });

  it("GroupSyncService never downgrades E2EE title or real member username", async () => {
    const groupStore = new MemoryGroupStore();
    await groupStore.upsertGroup({
      id: G1,
      encryptedMetadata: null,
      title: "Encrypted Title",
      titleUpdatedAt: 500,
      titleActorUserId: ALICE,
      createdByUserId: ALICE,
      createdAt: 1,
      myRole: "member",
      lastMessagePreview: "",
      lastMessageAt: 0,
      unreadCount: 0,
    });
    await groupStore.upsertMember({
      groupId: G1,
      userId: BOB,
      username: "bob_verified",
      usernameSource: "kt_verified",
      usernameUpdatedAt: 500,
      role: "member",
      joinedAt: 1,
      leftAt: null,
      serverDomain: "b.test",
    });

    const sync = new GroupSyncService({
      groupsApi: {
        listMembers: async () => [
          { userId: BOB, username: "bbbbbbbb@b.test", role: "member", joinedAt: new Date(1000).toISOString(), leftAt: null, serverDomain: "b.test" },
        ],
        listMine: async () => ({ items: [{ id: G1, encryptedMetadataBase64: null, createdByUserId: ALICE, createdAt: new Date(1000).toISOString(), myRole: "member", lastActivityAt: new Date(1000).toISOString() }], nextCursor: null }),
      } as unknown as GroupsApi,
      groupStore,
      senderKeys: {
        distributeOwnKey: async () => undefined,
        requestCatchUp: async () => undefined,
        rotateOwnSenderKey: async () => undefined,
        shareOwnKeyWithUser: async () => undefined,
      },
      localUserId: () => BOB,
    });

    await sync.syncGroup(G1);
    const g = await groupStore.getGroup(G1);
    expect(g?.encryptedMetadata).toBeNull();
    expect(g?.title).toBe("Encrypted Title");
    const bob = (await groupStore.listMembers(G1, false)).find((m) => m.userId === BOB);
    expect(bob?.username).toBe("bob_verified");
    expect(bob?.usernameSource).toBe("kt_verified");
  });
});

describe("resolveGroupMemberDisplay (Option 3) & GroupMemberKtVerifier (throttle/cache)", () => {
  it("prioritizes local 1:1 > E2EE > kt_failed warning fallback > placeholder", () => {
    expect(resolveGroupMemberDisplay({
      userId: BOB,
      memberUsername: "bob_e2ee",
      usernameSource: "kt_verified",
      serverDomain: "b.test",
      local1to1Username: "bob_contact",
    })).toEqual({ label: "bob_contact", source: "local_1to1", ktFailed: false, serverDomain: "b.test" });

    expect(resolveGroupMemberDisplay({
      userId: BOB,
      memberUsername: "bob_e2ee",
      usernameSource: "self_e2ee",
      serverDomain: "b.test",
    })).toEqual({ label: "bob_e2ee", source: "self_e2ee", ktFailed: false, serverDomain: "b.test" });

    expect(resolveGroupMemberDisplay({
      userId: BOB,
      memberUsername: "bob_spoof",
      usernameSource: "kt_failed",
      serverDomain: "b.test",
    })).toEqual({ label: "bbbbbbbb@b.test", source: "kt_failed", ktFailed: true, serverDomain: "b.test" });
  });

  it("caches KT results, handles transient errors, and caps calls per window", async () => {
    let now = 1_000_000;
    const groupStore = new MemoryGroupStore();
    await groupStore.upsertGroup({ id: G1, encryptedMetadata: null, createdByUserId: ALICE, createdAt: 1, myRole: "member", lastMessagePreview: "", lastMessageAt: 0, unreadCount: 0 });
    await groupStore.upsertMember({ groupId: G1, userId: BOB, username: "bob_ok", usernameSource: "self_e2ee", role: "member", joinedAt: 1, leftAt: null, serverDomain: "b.test" });

    const lookup = vi.fn(async (handle: string) => {
      if (handle === "bob_ok@b.test") return { userId: BOB };
      if (handle === "flaky@b.test") throw new Error("network down");
      return { userId: "99999999-9999-4999-8999-999999999999" };
    });
    const verifier = new GroupMemberKtVerifier({ lookup, groupStore, clock: () => now, onChanged: () => undefined });

    // First call hits lookup → kt_verified.
    expect(await verifier.verifyMember(G1, { userId: BOB, username: "bob_ok", usernameSource: "self_e2ee", serverDomain: "b.test" })).toBe("kt_verified");
    // Cached repeat does NOT hit lookup again.
    expect(await verifier.verifyMember(G1, { userId: BOB, username: "bob_ok", usernameSource: "self_e2ee", serverDomain: "b.test" })).toBe("kt_verified");
    expect(lookup).toHaveBeenCalledTimes(1);

    // Transient error returns null (does NOT mark kt_failed).
    expect(await verifier.verifyMember(G1, { userId: CAROL, username: "flaky", usernameSource: "self_e2ee", serverDomain: "b.test" })).toBeNull();

    // Mismatch → kt_failed.
    expect(await verifier.verifyMember(G1, { userId: MALLORY, username: "spoof", usernameSource: "self_e2ee", serverDomain: "b.test" })).toBe("kt_failed");

    // Throttle cap prevents flooding directory lookups beyond KT_VERIFY_MAX_PER_WINDOW.
    for (let i = 0; i < KT_VERIFY_MAX_PER_WINDOW + 5; i++) {
      await verifier.verifyMember(G1, { userId: `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`, username: `user_${i}`, usernameSource: "self_e2ee", serverDomain: "b.test" });
    }
    expect(lookup.mock.calls.length).toBeLessThanOrEqual(KT_VERIFY_MAX_PER_WINDOW);
  });
});

describe("SQLCipher migration 040 wipes legacy plaintext metadata", () => {
  it("clears encrypted_metadata and adds title + username provenance columns", async () => {
    const db = new SqliteCliDatabase();
    const close = () => db.close();
    try {
      const runner = new MigrationRunner();
      await runner.runMigrations(db, { upTo: 39 });
      await db.run(
        "INSERT INTO local_groups (id, encrypted_metadata, created_by_user_id, created_at, my_role, last_message_preview, last_message_at, unread_count) VALUES (?,?,?,?,?,?,?,?)",
        [G1, "eyJuYW1lIjoiU2VjcmV0In0=", ALICE, 1000, "admin", "", 0, 0],
      );
      expect(MIGRATION_040_SQL).toContain("UPDATE local_groups SET encrypted_metadata = NULL");
      await runner.runMigrations(db);
      const row = await db.getFirst<{ encrypted_metadata: string | null; title: string | null }>(
        "SELECT encrypted_metadata, title FROM local_groups WHERE id = ?",
        [G1],
      );
      expect(row?.encrypted_metadata).toBeNull();
      expect(row?.title).toBeNull();
    } finally {
      await close();
    }
  });
});
