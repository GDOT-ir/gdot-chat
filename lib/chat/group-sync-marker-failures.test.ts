import { randomUUID } from "node:crypto";

import { describe, expect, it, vi } from "vitest";

import type { GroupSummary } from "@/lib/api/groups-api";
import { MemoryGroupStore } from "@/lib/db/group-store";
import type { SignerKeyLookup } from "@/lib/identity/group-membership-verify";
import { appLockStore } from "@/lib/session/app-lock-store";
import { GroupSyncService } from "@/lib/session/group-sync-service";

function summary(id: string, over: Partial<GroupSummary> = {}): GroupSummary {
  return {
    id,
    encryptedMetadataBase64: null,
    createdByUserId: randomUUID(),
    createdAt: "2026-01-01T00:00:00.000Z",
    lastActivityAt: "2026-01-01T00:00:00.000Z",
    memberCount: 1,
    myRole: "member",
    homeServerDomain: null,
    ...over,
  };
}

describe("GroupSyncService only records markers for fully successful syncs", () => {
  function fixture() {
    const me = randomUUID();
    const state = {
      chain: "ok" as "ok" | "offline" | "invalid",
      federationFails: false,
      membersFail: false,
      dbFails: false,
      mikFails: false,
    };
    const member = () => ({
      userId: me,
      username: "me",
      role: "member",
      joinedAt: "2026-01-01T00:00:00.000Z",
      leftAt: null,
    });
    const listMembers = vi.fn(async (groupId: string) => {
      if (state.membersFail) throw new Error("members unavailable: " + groupId);
      return [member()];
    });
    const listMembership = vi.fn(async () => {
      if (state.chain === "offline") throw new Error("membership chain unavailable");
      if (state.chain === "invalid") {
        return [{ epoch: 1, bodyBase64: "AAAA", signatureBase64: "AAAA", signerUserId: me, signerDeviceId: me }];
      }
      return [];
    });
    const store = new MemoryGroupStore();
    const originalUpsert = store.upsertGroup.bind(store);
    vi.spyOn(store, "upsertGroup").mockImplementation(async (g) => {
      if (state.dbFails) throw new Error("database write failed");
      return originalUpsert(g);
    });
    const checkGroup = vi.fn(async () => {
      if (state.mikFails) throw new Error("identity check failed");
      return [] as string[];
    });
    const fetchFederatedGroupOps = vi.fn(async () => {
      if (state.federationFails) throw new Error("federation unavailable");
      return { homeServerDomain: "remote.example", members: [] };
    });
    const svc = new GroupSyncService({
      groupsApi: {
        listMine: async () => ({ items: [], nextCursor: null }),
        listMembers,
        listMembership,
      },
      groupStore: store,
      membershipSignerKey: () => (async () => null) as unknown as SignerKeyLookup,
      mikGuard: { checkGroup },
      federationClient: { fetchFederatedGroupOps } as never,
      senderKeys: {
        distributeOwnKey: async () => undefined,
        rotateOwnSenderKey: async () => undefined,
        shareOwnKeyWithUser: async () => undefined,
        requestCatchUp: async () => undefined,
      },
      localUserId: () => me,
      clock: () => 0,
    });
    const group = (over: Partial<GroupSummary> = {}) => summary(randomUUID(), { createdByUserId: me, ...over });
    const saved = (g: GroupSummary) => {
      // fullSyncDue is independent: needsSync(..., false) only inspects this group's marker.
      return !svc.listSyncMarkers.needsSync(g, false);
    };
    const refresh = (groups: GroupSummary[]) => svc.syncFromSummaries(groups, { skipUnchanged: true });
    return { svc, state, store, listMembers, listMembership, checkGroup, group, saved, refresh, me };
  }

  it("saves the marker after a successful sync and skips the next unchanged refresh", async () => {
    const f = fixture();
    const g = f.group();
    const [r] = await f.refresh([g]);
    expect(r!.status).toBe("synced");
    expect(f.saved(g)).toBe(true);
    expect(f.checkGroup).toHaveBeenCalledTimes(1);

    await f.refresh([{ ...g }]);
    expect(f.listMembers).toHaveBeenCalledTimes(1);
    expect(f.checkGroup).toHaveBeenCalledTimes(1);
  });

  it("does not save a marker when the membership chain fails to load, and retries on the next refresh", async () => {
    const f = fixture();
    const g = f.group();
    await f.store.upsertMember({
      groupId: g.id,
      userId: f.me,
      username: "me",
      role: "member",
      joinedAt: 1,
      leftAt: null,
    });
    f.state.chain = "offline";
    const [r] = await f.refresh([g]);
    expect(r!.status).toBe("synced"); // last verified local state is kept, but the run was incomplete
    expect(f.saved(g)).toBe(false);

    f.state.chain = "ok";
    await f.refresh([g]);
    expect(f.listMembership).toHaveBeenCalledTimes(2);
    expect(f.checkGroup).toHaveBeenCalledTimes(1);
    expect(f.saved(g)).toBe(true);

    await f.refresh([g]);
    expect(f.listMembership).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["membership chain", "chain"],
    ["invalid membership chain", "invalid"],
    ["members fetch", "membersFail"],
    ["federation fetch", "federationFails"],
    ["mid-sync database write", "dbFails"],
    ["identity key guard", "mikFails"],
  ] as const)("clears an existing marker after a %s failure and saves one after recovery", async (_name, kind) => {
    const f = fixture();
    const g = f.group({ homeServerDomain: "remote.example" });
    await f.refresh([g]);
    expect(f.saved(g)).toBe(true);

    if (kind === "chain") f.state.chain = "offline";
    else if (kind === "invalid") f.state.chain = "invalid";
    else f.state[kind] = true;

    // Force a re-sync of the same summary while the previous marker is still present.
    f.svc.listSyncMarkers.invalidateAll();
    await f.refresh([g]);
    expect(f.saved(g)).toBe(false);

    // A direct (non-list) sync that fails must clear an existing marker too.
    f.svc.listSyncMarkers.recordSynced(g);
    await f.svc.syncGroup(g.id, g).catch(() => undefined);
    expect(f.saved(g)).toBe(false);

    f.state.chain = "ok";
    f.state.membersFail = false;
    f.state.federationFails = false;
    f.state.dbFails = false;
    f.state.mikFails = false;
    const before = f.listMembers.mock.calls.length;
    await f.refresh([g]);
    expect(f.listMembers.mock.calls.length).toBe(before + 1);
    expect(f.saved(g)).toBe(true);
  });

  it("a thrown error on the first sync saves no marker; other successful groups still save theirs", async () => {
    const f = fixture();
    const bad = f.group();
    const good = f.group();
    const original = f.listMembers.getMockImplementation()!;
    f.listMembers.mockImplementation(async (id: string) => {
      if (id === bad.id) throw new Error("unexpected failure");
      return original(id);
    });
    await expect(f.refresh([bad])).resolves.toEqual([]);
    expect(f.saved(bad)).toBe(false);

    await f.refresh([bad, good]);
    expect(f.saved(bad)).toBe(false);
    expect(f.saved(good)).toBe(true);

    f.listMembers.mockImplementation(original);
    f.listMembers.mockClear();
    await f.refresh([bad, good]);
    expect(f.listMembers.mock.calls.map((c) => c[0])).toContain(bad.id);
    expect(f.saved(bad)).toBe(true);
  });

  it("does not record a marker when the app locks during a sync", async () => {
    const f = fixture();
    const g = f.group();
    f.checkGroup.mockImplementationOnce(async () => {
      appLockStore.lock();
      return [];
    });
    try {
      await f.refresh([g]);
      expect(f.saved(g)).toBe(false);
    } finally {
      appLockStore.unlock();
    }
  });
});
