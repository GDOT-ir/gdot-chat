import { signTestBytes } from "@/lib/test/sign-test-helper";
import { describe, expect, it, vi } from "vitest";

import type { GroupSummary } from "@/lib/api/groups-api";
import { resolveGroupAdderUserId } from "@/lib/chat/group-invite-bus";
import { GroupStore, MemoryGroupStore } from "@/lib/db/group-store";
import { LATEST_MIGRATION_VERSION, MigrationRunner } from "@/lib/db/migration-runner";
import { encodeMembershipBody } from "@/lib/identity/group-membership";
import { GroupSyncService } from "@/lib/session/group-sync-service";
import { SqliteCliDatabase } from "@/lib/test/sqlite-cli-database";
import type { GroupAddPolicy } from "@/stores/settings-store";

const ME = "11111111-1111-4111-8111-111111111111";
const FRIEND = "22222222-2222-4222-8222-222222222222";
const STRANGER = "33333333-3333-4333-8333-333333333333";
const DEV = "44444444-4444-4444-8444-444444444444";
const GROUP = "55555555-5555-4555-8555-555555555555";
const MIK = new Uint8Array(32).fill(7);
const ZERO_HASH = new Uint8Array(32);

function makeSummary(creator: string, id = GROUP): GroupSummary {
  const now = new Date(1_700_000_000_000).toISOString();
  return {
    id,
    encryptedMetadataBase64: null,
    createdByUserId: creator,
    createdAt: now,
    lastActivityAt: now,
    memberCount: 2,
    myRole: "member",
  };
}

function makeHarness(opts: {
  accepted?: Set<string>;
  policy?: GroupAddPolicy;
  autoBlock?: boolean;
  leaveError?: Error | null;
  creator?: string;
}) {
  const groupStore = new MemoryGroupStore();
  const senderKeys = {
    distributeOwnKey: vi.fn(async () => undefined),
    rotateOwnSenderKey: vi.fn(async () => undefined),
    shareOwnKeyWithUser: vi.fn(async () => undefined),
    requestCatchUp: vi.fn(async () => undefined),
  };
  const leaveMock = vi.fn(async () => {
    if (opts.leaveError) throw opts.leaveError;
  });
  const blockMock = vi.fn(async () => undefined);
  const changedMock = vi.fn();
  const creator = opts.creator ?? STRANGER;

  const svc = new GroupSyncService({
    groupsApi: {
      listMine: async () => ({ items: [makeSummary(creator)], nextCursor: null }),
      listMembers: async () => [
        { userId: creator, username: "adder", role: "admin", joinedAt: new Date(1_700_000_000_000).toISOString(), leftAt: null },
        { userId: ME, username: "me", role: "member", joinedAt: new Date(1_700_000_001_000).toISOString(), leftAt: null },
      ],
      leave: leaveMock,
    },
    groupStore,
    senderKeys,
    localUserId: async () => ME,
    isPeerAccepted: async (uid) => opts.accepted?.has(uid) ?? false,
    groupAddPolicy: () => opts.policy ?? "everyone",
    autoBlockDisallowedGroupAdder: () => opts.autoBlock ?? false,
    onAutoBlockAdder: blockMock,
    onGroupInviteChanged: changedMock,
    clock: () => 1_700_000_010_000,
  });

  return { groupStore, senderKeys, leaveMock, blockMock, changedMock, svc };
}

describe("FEAT-29 Option 3: group invite requests and add policy", () => {
  it("resolveGroupAdderUserId prefers signed add op signer over genesis signer and creator fallback", () => {
    const genesisBody = encodeMembershipBody({
      groupId: GROUP,
      epoch: 1,
      prevHash: ZERO_HASH,
      op: "genesis",
      signerUserId: FRIEND,
      signerDeviceId: DEV,
      signerListVersion: 1,
      members: [{ userId: FRIEND, role: "admin", mik: MIK }],
    });
    const addBody = encodeMembershipBody({
      groupId: GROUP,
      epoch: 2,
      prevHash: new Uint8Array(32).fill(1),
      op: "add",
      signerUserId: STRANGER,
      signerDeviceId: DEV,
      signerListVersion: 1,
      subjectUserId: ME,
      subjectMik: MIK,
    });
    expect(
      resolveGroupAdderUserId({
        ops: [
          { epoch: 1, body: genesisBody, signature: signTestBytes("invite-genesis", genesisBody), signerUserId: FRIEND, signerDeviceId: DEV },
          { epoch: 2, body: addBody, signature: signTestBytes("invite-add", addBody), signerUserId: STRANGER, signerDeviceId: DEV },
        ],
        me: ME,
        fallbackCreatorUserId: FRIEND,
      }),
    ).toBe(STRANGER);
    expect(resolveGroupAdderUserId({ ops: [], me: ME, fallbackCreatorUserId: FRIEND })).toBe(FRIEND);
  });

  it("under policy 'everyone', unaccepted adder goes to pending without distributing sender key", async () => {
    const h = makeHarness({ policy: "everyone", accepted: new Set([FRIEND]), creator: STRANGER });
    const res = await h.svc.syncGroup(GROUP, makeSummary(STRANGER));
    expect(res.status).toBe("synced");
    expect(res.inviteState).toBe("pending");
    const g = await h.groupStore.getGroup(GROUP);
    expect(g?.inviteState).toBe("pending");
    expect(g?.invitedByUserId).toBe(STRANGER);
    expect(h.senderKeys.distributeOwnKey).not.toHaveBeenCalled();
    expect(h.senderKeys.requestCatchUp).not.toHaveBeenCalled();
    expect(h.leaveMock).not.toHaveBeenCalled();
    expect(h.changedMock).toHaveBeenCalledTimes(1);
  });

  it("accepted adder or self-created group joins normally and distributes sender key", async () => {
    const hFriend = makeHarness({ policy: "contacts", accepted: new Set([FRIEND]), creator: FRIEND });
    const rFriend = await hFriend.svc.syncGroup(GROUP, makeSummary(FRIEND));
    expect(rFriend.status).toBe("synced");
    expect(rFriend.inviteState).toBe("accepted");
    expect(hFriend.senderKeys.distributeOwnKey).toHaveBeenCalledWith(GROUP);

    const hSelf = makeHarness({ policy: "nobody", creator: ME });
    const rSelf = await hSelf.svc.syncGroup(GROUP, makeSummary(ME));
    expect(rSelf.status).toBe("synced");
    expect(rSelf.inviteState).toBe("accepted");
    expect(hSelf.leaveMock).not.toHaveBeenCalled();
    expect(hSelf.senderKeys.distributeOwnKey).toHaveBeenCalledWith(GROUP);
  });

  it("under 'contacts' and 'nobody', auto-leaves disallowed adders and optionally blocks them", async () => {
    const hContacts = makeHarness({ policy: "contacts", accepted: new Set(), autoBlock: true, creator: STRANGER });
    const rContacts = await hContacts.svc.syncGroup(GROUP, makeSummary(STRANGER));
    expect(rContacts.status).toBe("auto_left");
    expect(hContacts.leaveMock).toHaveBeenCalledWith(GROUP);
    expect(hContacts.blockMock).toHaveBeenCalledWith(STRANGER);
    expect(hContacts.senderKeys.distributeOwnKey).not.toHaveBeenCalled();

    const hNobody = makeHarness({ policy: "nobody", accepted: new Set([FRIEND]), autoBlock: false, creator: FRIEND });
    const rNobody = await hNobody.svc.syncGroup(GROUP, makeSummary(FRIEND));
    expect(rNobody.status).toBe("auto_left");
    expect(hNobody.leaveMock).toHaveBeenCalledWith(GROUP);
    expect(hNobody.blockMock).not.toHaveBeenCalled();
  });

  it("when auto-leave fails (e.g. offline), falls back safely to pending instead of joining", async () => {
    const h = makeHarness({ policy: "nobody", creator: STRANGER, leaveError: new Error("offline") });
    const res = await h.svc.syncGroup(GROUP, makeSummary(STRANGER));
    expect(res.status).toBe("synced");
    expect(res.inviteState).toBe("pending");
    expect((await h.groupStore.getGroup(GROUP))?.inviteState).toBe("pending");
    expect(h.senderKeys.distributeOwnKey).not.toHaveBeenCalled();
  });

  it("SQLCipher migration 036 defaults existing groups to 'accepted' and persists pending invite state across upsertGroup", async () => {
    expect(LATEST_MIGRATION_VERSION).toBeGreaterThanOrEqual(36);
    const db = new SqliteCliDatabase();
    try {
      const runner = new MigrationRunner();
      await runner.runMigrations(db, { upTo: 35 });
      await db.run(
        "INSERT INTO local_groups (id, encrypted_metadata, created_by_user_id, created_at, my_role, last_message_preview, last_message_at, unread_count) VALUES (?,?,?,?,?,?,?,?)",
        ["legacy-g1", null, FRIEND, 1000, "member", "hi", 1000, 0],
      );

      await runner.runMigrations(db);
      const store = new GroupStore(db);
      const legacy = await store.getGroup("legacy-g1");
      expect(legacy?.inviteState).toBe("accepted");
      expect(legacy?.invitedByUserId).toBeNull();

      await store.upsertGroup({
        id: GROUP,
        encryptedMetadata: null,
        createdByUserId: STRANGER,
        createdAt: 2000,
        myRole: "member",
        lastMessagePreview: "",
        lastMessageAt: 2000,
        unreadCount: 0,
        inviteState: "pending",
        invitedByUserId: STRANGER,
      });
      // Re-upsert without invite fields must preserve pending state & adder.
      await store.upsertGroup({
        id: GROUP,
        encryptedMetadata: null,
        createdByUserId: STRANGER,
        createdAt: 2000,
        myRole: "member",
        lastMessagePreview: "new msg",
        lastMessageAt: 3000,
        unreadCount: 1,
      });
      const stillPending = await store.getGroup(GROUP);
      expect(stillPending?.inviteState).toBe("pending");
      expect(stillPending?.invitedByUserId).toBe(STRANGER);
      expect(stillPending?.lastMessagePreview).toBe("new msg");

      await store.setGroupInviteState(GROUP, "accepted");
      expect((await store.getGroup(GROUP))?.inviteState).toBe("accepted");
    } finally {
      await db.close();
    }
  });
});

describe("FEAT-29: receipt and delivery suppression while group invite is pending", () => {
  it("SyncReceiptsHelper.markGroupMessagesRead and markMessagesRead suppress receipts and own-device read sync while pending, then resume after Accept", async () => {
    const { SyncReceiptsHelper } = await import("@/lib/session/sync/receipts");
    const groupStore = new MemoryGroupStore();
    await groupStore.upsertGroup({
      id: GROUP,
      encryptedMetadata: null,
      createdByUserId: STRANGER,
      createdAt: 1000,
      myRole: "member",
      lastMessagePreview: "",
      lastMessageAt: 1000,
      unreadCount: 1,
      inviteState: "pending",
      invitedByUserId: STRANGER,
    });

    const encryptAndPost = vi.fn(async () => ({ envelopeId: "env-1" }));
    const groupReceiptUpsert = vi.fn(async () => undefined);
    const applyReads = vi.fn(async (items: { message: { clientId: string; senderUserId?: string } }[]) =>
      items.map((x) => x.message),
    );
    const readSyncEnqueue = vi.fn(async () => undefined);

    const helper = new SyncReceiptsHelper({
      inbound: { applyReads } as never,
      readSync: { enqueue: readSyncEnqueue } as never,
      conversationStore: { getById: async () => null } as never,
      identityStore: { getLocalIdentity: async () => ({ userId: ME, deviceId: DEV }) } as never,
      groupStore,
      groupReceiptStore: { upsert: groupReceiptUpsert, aggregate: () => null } as never,
      clock: () => 5000,
      sendGuard: () => undefined,
      readReceiptsEnabled: () => true,
      getDisappearing: () => null,
      getGroupSenderKeyService: () => null,
      encryptAndPost,
    });

    const incomingLocalMsg = {
      id: "m1",
      clientId: "cm-1",
      conversationId: GROUP,
      direction: "incoming" as const,
      kind: "text" as const,
      plaintext: "hi",
      status: "delivered" as const,
      senderDeviceId: DEV,
      senderUserId: STRANGER,
      serverEnvelopeId: "s-1",
      createdAt: 1000,
    };

    // While pending: zero group read receipts, zero local receipt writes, zero own-device read sync.
    await helper.markGroupMessagesRead(GROUP, [
      { clientMessageId: "cm-1", senderUserId: STRANGER, senderDeviceId: DEV },
    ]);
    const markedPending = await helper.markMessagesRead(GROUP, [incomingLocalMsg]);
    expect(markedPending).toBe(0);
    expect(groupReceiptUpsert).not.toHaveBeenCalled();
    expect(encryptAndPost).not.toHaveBeenCalled();
    expect(applyReads).not.toHaveBeenCalled();
    expect(readSyncEnqueue).not.toHaveBeenCalled();

    // After Accept: both read receipts and own-device read sync (it.g = true) work normally.
    await groupStore.setGroupInviteState(GROUP, "accepted");
    await helper.markGroupMessagesRead(GROUP, [
      { clientMessageId: "cm-1", senderUserId: STRANGER, senderDeviceId: DEV },
    ]);
    const markedAccepted = await helper.markMessagesRead(GROUP, [incomingLocalMsg]);
    expect(markedAccepted).toBe(1);
    expect(groupReceiptUpsert).toHaveBeenCalledTimes(1);
    expect(encryptAndPost).toHaveBeenCalledTimes(1);
    expect(applyReads).toHaveBeenCalledTimes(1);
    expect(readSyncEnqueue).toHaveBeenCalledWith([
      expect.objectContaining({ c: GROUP, m: "cm-1", g: true, s: STRANGER }),
    ]);
  });

  it("maybeSendDeliveryReceipt suppresses group delivery receipts while pending, then resumes after Accept", async () => {
    const { maybeSendDeliveryReceipt } = await import("@/lib/session/inbound/reactions-receipts");
    const groupStore = new MemoryGroupStore();
    await groupStore.upsertGroup({
      id: GROUP,
      encryptedMetadata: null,
      createdByUserId: STRANGER,
      createdAt: 1000,
      myRole: "member",
      lastMessagePreview: "",
      lastMessageAt: 1000,
      unreadCount: 0,
      inviteState: "pending",
      invitedByUserId: STRANGER,
    });

    const sendEncrypted = vi.fn(async () => ({ envelopeId: "d-1" }));
    const rt = {
      deps: { groupStore, sendEncrypted },
    } as never;
    const conv = {
      id: GROUP,
      peerUserId: STRANGER,
      peerUsername: "stranger",
      peerDeviceId: DEV,
      lastMessagePreview: "",
      lastMessageAt: 0,
      unreadCount: 0,
    };

    await maybeSendDeliveryReceipt(rt, conv, ["cm-1"], GROUP);
    expect(sendEncrypted).not.toHaveBeenCalled();

    await groupStore.setGroupInviteState(GROUP, "accepted");
    await maybeSendDeliveryReceipt(rt, conv, ["cm-1"], GROUP);
    await new Promise((r) => setTimeout(r, 0));
    expect(sendEncrypted).toHaveBeenCalledTimes(1);
    expect(sendEncrypted).toHaveBeenCalledWith(
      conv,
      expect.stringContaining('"delivered"'),
    );
  });
});
