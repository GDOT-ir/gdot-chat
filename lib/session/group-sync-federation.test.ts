import { describe, expect, it, vi } from "vitest";

import type { GroupMember, GroupSummary } from "@/lib/api/groups-api";
import { MemoryGroupStore } from "@/lib/db/group-store";
import { GroupSyncService } from "@/lib/session/group-sync-service";

function makeSenderKeys() {
  return {
    distributeOwnKey: vi.fn(async () => undefined),
    rotateOwnSenderKey: vi.fn(async () => undefined),
    shareOwnKeyWithUser: vi.fn(async () => undefined),
    requestCatchUp: vi.fn(async () => undefined),
  };
}

function makeSummary(id: string, homeServerDomain: string | null = null): GroupSummary {
  return {
    id,
    encryptedMetadataBase64: null,
    createdByUserId: "u-alice",
    createdAt: "2026-12-26T10:00:00.000Z",
    lastActivityAt: "2026-12-26T10:05:00.000Z",
    memberCount: 2,
    myRole: "member",
    homeServerDomain,
  };
}

describe("GroupSyncService — FEAT-34 federation domain sync", () => {
  it("keeps purely local groups null and does not call fetchFederatedGroupOps", async () => {
    const groupStore = new MemoryGroupStore();
    const fetchOps = vi.fn();
    const svc = new GroupSyncService({
      groupsApi: {
        listMine: async () => ({ items: [makeSummary("g-local", null)], nextCursor: null }),
        listMembers: async () => [
          { userId: "u-me", username: "me", role: "admin", joinedAt: "2026-12-26T10:00:00Z", leftAt: null, serverDomain: null },
          { userId: "u-carol", username: "carol", role: "member", joinedAt: "2026-12-26T10:00:00Z", leftAt: null, serverDomain: null },
        ],
      },
      groupStore,
      senderKeys: makeSenderKeys(),
      localUserId: () => "u-me",
      federationClient: { fetchFederatedGroupOps: fetchOps },
    });

    await svc.syncAll();

    expect(fetchOps).not.toHaveBeenCalled();
    expect((await groupStore.getGroup("g-local"))?.homeServerDomain).toBeNull();
    const members = await groupStore.listMembers("g-local", true);
    expect(members.every((m) => m.serverDomain == null)).toBe(true);
  });

  it("persists remote member domains for local-home mixed-member groups without calling fetchFederatedGroupOps", async () => {
    const groupStore = new MemoryGroupStore();
    const fetchOps = vi.fn();
    const svc = new GroupSyncService({
      groupsApi: {
        listMine: async () => ({ items: [makeSummary("g-mixed", null)], nextCursor: null }),
        listMembers: async () => [
          { userId: "u-me", username: "me", role: "admin", joinedAt: "2026-12-26T10:00:00Z", leftAt: null, serverDomain: null },
          { userId: "u-bob", username: "u-bob@peer-b.test", role: "member", joinedAt: "2026-12-26T10:00:00Z", leftAt: null, serverDomain: "PEER-B.TEST" },
        ],
      },
      groupStore,
      senderKeys: makeSenderKeys(),
      localUserId: () => "u-me",
      federationClient: { fetchFederatedGroupOps: fetchOps },
    });

    await svc.syncAll();

    expect(fetchOps).not.toHaveBeenCalled();
    expect((await groupStore.getGroup("g-mixed"))?.homeServerDomain).toBeNull();
    const members = await groupStore.listMembers("g-mixed", true);
    expect(members.find((m) => m.userId === "u-me")?.serverDomain).toBeNull();
    expect(members.find((m) => m.userId === "u-bob")?.serverDomain).toBe("peer-b.test");
  });

  it("calls fetchFederatedGroupOps for remote-home groups, fills missing domains, and degrades cleanly on failure", async () => {
    const groupStore = new MemoryGroupStore();
    const fetchOps = vi.fn(async () => ({
      groupId: "g-remote",
      homeServerDomain: "REMOTE-X.TEST",
      members: [
        { userId: "u-me", serverDomain: "local-b.test", role: "member" as const, active: true },
        { userId: "u-local-peer", serverDomain: "local-b.test", role: "member" as const, active: true },
        { userId: "u-alice", serverDomain: "REMOTE-X.TEST", role: "admin" as const, active: true },
      ],
      ops: [],
      hasMore: false,
      nextAfterEpoch: null,
    }));
    const listMembers = vi.fn(async (): Promise<GroupMember[]> => [
      { userId: "u-me", username: "me", role: "member", joinedAt: "2026-12-26T10:00:00Z", leftAt: null, serverDomain: null },
      { userId: "u-local-peer", username: "peer", role: "member", joinedAt: "2026-12-26T10:00:00Z", leftAt: null, serverDomain: null },
      { userId: "u-alice", username: "alice", role: "admin", joinedAt: "2026-12-26T10:00:00Z", leftAt: null },
    ]);

    const svc = new GroupSyncService({
      groupsApi: {
        listMine: async () => ({ items: [makeSummary("g-remote", "remote-x.test")], nextCursor: null }),
        listMembers,
      },
      groupStore,
      senderKeys: makeSenderKeys(),
      localUserId: () => "u-me",
    });
    svc.setFederationClient({ fetchFederatedGroupOps: fetchOps });

    await svc.syncAll();

    expect(fetchOps).toHaveBeenCalledWith("g-remote", "remote-x.test");
    expect((await groupStore.getGroup("g-remote"))?.homeServerDomain).toBe("remote-x.test");
    const members = await groupStore.listMembers("g-remote", true);
    expect(members.find((m) => m.userId === "u-me")?.serverDomain).toBeNull();
    expect(members.find((m) => m.userId === "u-local-peer")?.serverDomain).toBeNull();
    expect(members.find((m) => m.userId === "u-alice")?.serverDomain).toBe("remote-x.test");

    // Transient federation error keeps existing synced values intact
    fetchOps.mockRejectedValueOnce(new Error("S2S offline"));
    await svc.syncGroup("g-remote", makeSummary("g-remote", "remote-x.test"));
    expect((await groupStore.getGroup("g-remote"))?.homeServerDomain).toBe("remote-x.test");
    expect((await groupStore.listMembers("g-remote", true)).find((m) => m.userId === "u-alice")?.serverDomain).toBe("remote-x.test");
  });
});
