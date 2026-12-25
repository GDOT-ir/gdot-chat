import { describe, expect, it, vi } from "vitest";
import type { GroupMember, GroupMembershipOp } from "@/lib/api/groups-api";
import { MemoryGroupStore } from "@/lib/db/group-store";
import { GroupSyncService } from "@/lib/session/group-sync-service";
import { chainBuilder, keys, user } from "@/lib/test/membership-fixtures";

describe("GroupSyncService incremental membership sync (PERF-22)", () => {
  it("persists verified epoch and requests only newer ops on subsequent syncs", async () => {
    const [admin, me, bob] = [user(), user(), user()];
    const groupId = crypto.randomUUID();
    const ch = chainBuilder(groupId);
    ch.genesis(admin, [me]);

    const seenAfterEpochs: number[] = [];
    const groupStore = new MemoryGroupStore();
    const members: GroupMember[] = [admin, me].map((u) => ({
      userId: u.userId,
      username: u.userId.slice(0, 6),
      role: u === admin ? "admin" : "member",
      joinedAt: new Date().toISOString(),
      leftAt: null,
    }));

    const listMembership = vi.fn(
      async (_gid: string, opts?: { afterEpoch?: number; limit?: number }): Promise<GroupMembershipOp[]> => {
        const after = opts?.afterEpoch ?? 0;
        seenAfterEpochs.push(after);
        return ch.served().filter((o) => o.epoch > after);
      },
    );

    const sync = new GroupSyncService({
      groupsApi: {
        listMine: async () => ({ items: [], nextCursor: null }),
        listMembers: async () => members,
        listMembership,
      },
      groupStore,
      senderKeys: {
        distributeOwnKey: vi.fn(async () => undefined),
        rotateOwnSenderKey: vi.fn(async () => undefined),
        shareOwnKeyWithUser: vi.fn(async () => undefined),
        requestCatchUp: vi.fn(async () => undefined),
      },
      localUserId: () => me.userId,
      membershipSignerKey: () => keys([admin, me, bob]).lookup,
    });

    // First sync starts from 0 and verifies epoch 1.
    await sync.syncGroup(groupId);
    expect(seenAfterEpochs).toEqual([0]);
    expect((await groupStore.getGroup(groupId))?.membershipEpoch).toBe(1);

    // Second sync with no changes requests afterEpoch=1 and receives [].
    await sync.syncGroup(groupId);
    expect(seenAfterEpochs).toEqual([0, 1]);
    expect(await groupStore.listMembershipOps(groupId)).toHaveLength(1);

    // Server appends epoch 2 (add bob). Third sync requests afterEpoch=1 and receives only epoch 2.
    ch.add(admin, bob);
    members.push({
      userId: bob.userId,
      username: bob.userId.slice(0, 6),
      role: "member",
      joinedAt: new Date().toISOString(),
      leftAt: null,
    });
    const res = await sync.syncGroup(groupId);
    expect(seenAfterEpochs).toEqual([0, 1, 1]);
    expect(res.added).toEqual([bob.userId]);
    expect((await groupStore.getGroup(groupId))?.membershipEpoch).toBe(2);
    expect(await groupStore.listMembershipOps(groupId)).toHaveLength(2);

    // Fourth sync requests afterEpoch=2.
    await sync.syncGroup(groupId);
    expect(seenAfterEpochs).toEqual([0, 1, 1, 2]);
  });

  it("still detects rollback when a legacy server ignores afterEpoch and returns fewer ops", async () => {
    const [admin, me, bob] = [user(), user(), user()];
    const groupId = crypto.randomUUID();
    const ch = chainBuilder(groupId);
    ch.genesis(admin, [me]);
    ch.add(admin, bob);
    const full = ch.served();
    let served = full;
    const rejected: string[] = [];
    const groupStore = new MemoryGroupStore();

    const sync = new GroupSyncService({
      groupsApi: {
        listMine: async () => ({ items: [], nextCursor: null }),
        listMembers: async () => [admin, me, bob].map((u) => ({
          userId: u.userId,
          username: u.userId.slice(0, 6),
          role: u === admin ? "admin" : "member",
          joinedAt: new Date().toISOString(),
          leftAt: null,
        })),
        listMembership: async () => served,
      },
      groupStore,
      senderKeys: {
        distributeOwnKey: vi.fn(async () => undefined),
        rotateOwnSenderKey: vi.fn(async () => undefined),
        shareOwnKeyWithUser: vi.fn(async () => undefined),
        requestCatchUp: vi.fn(async () => undefined),
      },
      localUserId: () => me.userId,
      membershipSignerKey: () => keys([admin, me, bob]).lookup,
      onMembershipRejected: async (_g, info) => {
        rejected.push(info.reason);
      },
    });

    await sync.syncGroup(groupId);
    expect((await groupStore.getGroup(groupId))?.membershipEpoch).toBe(2);

    served = full.slice(0, 1);
    await sync.syncGroup(groupId);
    expect(rejected).toEqual(["rollback"]);
    expect((await groupStore.getGroup(groupId))?.membershipEpoch).toBe(2);
  });
});
