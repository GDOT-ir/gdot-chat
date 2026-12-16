/**
 * Phase 3 round 2: GroupSyncService with signed membership. The verified chain decides who is in;
 * server-only members stay quarantined on every sync; a rollback / fork / bad signature / load
 * error never falls back to the server list. Fresh group, users and keys per test.
 */
import { describe, expect, it, vi } from "vitest";

import type { GroupMember, GroupMembershipOp } from "@/lib/api/groups-api";
import { MemoryGroupStore } from "@/lib/db/group-store";
import { GroupSyncService } from "@/lib/session/group-sync-service";
import { chainBuilder, keys, user, type User } from "@/lib/test/membership-fixtures";

function setup(me: User) {
  const groupId = crypto.randomUUID();
  const server: { members: GroupMember[]; chain: GroupMembershipOp[]; failChain: boolean } = {
    members: [],
    chain: [],
    failChain: false,
  };
  const groupStore = new MemoryGroupStore();
  const senderKeys = {
    distributeOwnKey: vi.fn(async () => undefined),
    rotateOwnSenderKey: vi.fn(async () => undefined),
    shareOwnKeyWithUser: vi.fn(async () => undefined),
    requestCatchUp: vi.fn(async () => undefined),
  };
  const rejected: { reason: string; epoch: number }[] = [];
  const onMembersAdded = vi.fn(async () => undefined);
  let signers: User[] = [];
  const sync = new GroupSyncService({
    groupsApi: {
      listMine: async () => ({
        items: [{ id: groupId, encryptedMetadataBase64: null, createdByUserId: "", createdAt: new Date().toISOString(), lastActivityAt: new Date().toISOString(), memberCount: 0, myRole: "member" }],
        nextCursor: null,
      }),
      listMembers: async () => server.members,
      listMembership: async () => {
        if (server.failChain) throw Object.assign(new Error("server error"), { status: 500 });
        return server.chain;
      },
    },
    groupStore,
    senderKeys,
    localUserId: () => me.userId,
    membershipSignerKey: () => keys(signers).lookup,
    onMembershipRejected: async (_g, info) => {
      rejected.push(info);
    },
    onMembersAdded,
  });
  const list = (...users: User[]) => {
    server.members = users.map((u) => ({ userId: u.userId, username: u.userId.slice(0, 6), role: "member", joinedAt: new Date().toISOString(), leftAt: null }));
  };
  return { groupId, server, groupStore, senderKeys, rejected, onMembersAdded, sync, list, setSigners: (u: User[]) => (signers = u) };
}

const ids = (rows: { userId: string }[]) => rows.map((r) => r.userId).sort();

describe("GroupSyncService with signed membership", () => {
  it("stores the verified chain and keeps a server-only member quarantined on every sync", async () => {
    const [a, me, ghost] = [user(), user(), user()];
    const t = setup(me);
    t.setSigners([a, me]);
    const ch = chainBuilder(t.groupId);
    ch.genesis(a, [me]);
    t.server.chain = ch.served();
    t.list(a, me);
    expect((await t.sync.syncGroup(t.groupId)).joined).toBe(true);
    expect(await t.groupStore.listMembershipOps(t.groupId)).toHaveLength(1);
    expect(await t.groupStore.getGroup(t.groupId)).toMatchObject({ membershipEpoch: 1, membershipConfirmed: true });

    t.list(a, me, ghost); // the server adds a ghost with no signed statement
    for (let i = 0; i < 3; i++) {
      const r = await t.sync.syncGroup(t.groupId);
      expect(r.added).toEqual([]);
      expect(ids(await t.groupStore.listMembers(t.groupId, true))).toEqual(ids([a, me]));
      const row = (await t.groupStore.listMembers(t.groupId, false)).find((m) => m.userId === ghost.userId);
      expect(row?.authState).toBe("quarantine");
    }
    expect(t.onMembersAdded).not.toHaveBeenCalled();
    expect(t.senderKeys.shareOwnKeyWithUser).not.toHaveBeenCalledWith(t.groupId, ghost.userId);
    expect(t.senderKeys.distributeOwnKey).toHaveBeenCalledTimes(1); // only on join
  });

  it("a signed add makes the quarantined user a real member (pending review)", async () => {
    const [a, me, c] = [user(), user(), user()];
    const t = setup(me);
    t.setSigners([a]);
    const ch = chainBuilder(t.groupId);
    ch.genesis(a, [me]);
    t.server.chain = ch.served();
    t.list(a, me, c);
    await t.sync.syncGroup(t.groupId);
    expect((await t.groupStore.listMembers(t.groupId, false)).find((m) => m.userId === c.userId)?.authState).toBe("quarantine");
    ch.add(a, c);
    t.server.chain = ch.served();
    const r = await t.sync.syncGroup(t.groupId);
    expect(r.added).toEqual([c.userId]);
    const row = (await t.groupStore.listMembers(t.groupId, true)).find((m) => m.userId === c.userId);
    expect(row).toMatchObject({ authState: "member", reviewState: "pending", joinedEpoch: 2 });
    expect(Array.from(row!.pinnedMik!)).toEqual(Array.from(c.mik));
    expect(t.onMembersAdded).toHaveBeenCalledWith(t.groupId, [c.userId]);
  });

  it("rollback: a shorter chain is refused, the removed member stays out and an alert is raised", async () => {
    const [a, me, b] = [user(), user(), user()];
    const t = setup(me);
    t.setSigners([a]);
    const ch = chainBuilder(t.groupId);
    ch.genesis(a, [me, b]);
    ch.remove(a, b);
    t.server.chain = ch.served();
    t.list(a, me);
    await t.sync.syncGroup(t.groupId);
    expect(ids(await t.groupStore.listMembers(t.groupId, true))).toEqual(ids([a, me]));

    t.server.chain = ch.served().slice(0, 1); // hide the removal
    t.list(a, me, b);
    await t.sync.syncGroup(t.groupId);
    expect(t.rejected).toEqual([expect.objectContaining({ reason: "rollback" })]);
    expect(ids(await t.groupStore.listMembers(t.groupId, true))).toEqual(ids([a, me]));
    expect(await t.groupStore.listMembershipOps(t.groupId)).toHaveLength(2);
    expect(await t.groupStore.getGroup(t.groupId)).toMatchObject({ membershipEpoch: 2 });
  });

  it("fork and bad signature: the last verified members stay", async () => {
    const [a, me, c, d] = [user(), user(), user(), user()];
    const t = setup(me);
    t.setSigners([a]);
    const honest = chainBuilder(t.groupId);
    honest.genesis(a, [me]);
    honest.add(a, c);
    t.server.chain = honest.served();
    t.list(a, me, c);
    await t.sync.syncGroup(t.groupId);

    const fork = chainBuilder(t.groupId);
    fork.genesis(a, [me]);
    fork.add(a, d);
    t.server.chain = fork.served();
    t.list(a, me, d);
    await t.sync.syncGroup(t.groupId);
    expect(t.rejected.at(-1)?.reason).toBe("fork");
    expect(ids(await t.groupStore.listMembers(t.groupId, true))).toEqual(ids([a, me, c]));

    honest.add(a, d, crypto.getRandomValues(new Uint8Array(32))); // forged
    t.server.chain = honest.served();
    await t.sync.syncGroup(t.groupId);
    expect(t.rejected.at(-1)?.reason).toBe("bad_signature");
    expect(ids(await t.groupStore.listMembers(t.groupId, true))).toEqual(ids([a, me, c]));
  });

  it("a chain load error never falls back to the server's member list", async () => {
    const [a, me, ghost] = [user(), user(), user()];
    const t = setup(me);
    t.setSigners([a]);
    const ch = chainBuilder(t.groupId);
    ch.genesis(a, [me]);
    t.server.chain = ch.served();
    t.list(a, me);
    await t.sync.syncGroup(t.groupId);

    t.server.failChain = true;
    t.list(a, me, ghost);
    const r = await t.sync.syncGroup(t.groupId);
    expect(r.status).toBe("synced");
    expect(ids(await t.groupStore.listMembers(t.groupId, true))).toEqual(ids([a, me]));
    expect((await t.groupStore.listMembers(t.groupId, false)).some((m) => m.userId === ghost.userId)).toBe(false);
  });

  it("a fresh phone given a forged chain trusts nobody", async () => {
    const [a, me] = [user(), user()];
    const t = setup(me);
    t.setSigners([]); // a's device is not in any verified list
    const ch = chainBuilder(t.groupId);
    ch.genesis(a, [me]);
    t.server.chain = ch.served();
    t.list(a, me);
    const r = await t.sync.syncGroup(t.groupId);
    expect(r.status).toBe("not_member");
    expect(await t.groupStore.listMembers(t.groupId, true)).toEqual([]);
    expect(t.senderKeys.distributeOwnKey).not.toHaveBeenCalled();
    expect(t.rejected[0]?.reason).toBe("unknown_signer");
  });

  it("a legacy group (no chain yet) quarantines server newcomers after the first sync", async () => {
    const [a, me, newcomer] = [user(), user(), user()];
    const t = setup(me);
    t.list(a, me);
    await t.sync.syncGroup(t.groupId);
    expect(ids(await t.groupStore.listMembers(t.groupId, true))).toEqual(ids([a, me]));
    t.list(a, me, newcomer);
    await t.sync.syncGroup(t.groupId);
    await t.sync.syncGroup(t.groupId);
    expect(ids(await t.groupStore.listMembers(t.groupId, true))).toEqual(ids([a, me]));
    expect((await t.groupStore.listMembers(t.groupId, false)).find((m) => m.userId === newcomer.userId)?.authState).toBe("quarantine");
  });
});
