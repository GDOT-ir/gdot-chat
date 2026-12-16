/**
 * Round 2b: GroupSyncService — identity-key check on sync, "left" lines from signed leave
 * statements, membership heads reported by members (hidden / diverged changes) and the first-sync
 * recent-signer check. Fresh group, users and keys per test.
 */
import { describe, expect, it, vi } from "vitest";

import type { GroupMember, GroupMembershipOp } from "@/lib/api/groups-api";
import { MemoryGroupStore } from "@/lib/db/group-store";
import { membershipHash } from "@/lib/identity/group-membership";
import { GroupMikGuard } from "@/lib/session/group-mik-guard";
import { GroupSyncService } from "@/lib/session/group-sync-service";
import { chainBuilder, keys, user, type User } from "@/lib/test/membership-fixtures";

function setup(me: User, opts: { gone?: Set<string> } = {}) {
  const groupId = crypto.randomUUID();
  const server: { members: GroupMember[]; chain: GroupMembershipOp[] } = { members: [], chain: [] };
  const groupStore = new MemoryGroupStore();
  const senderKeys = {
    distributeOwnKey: vi.fn(async () => undefined),
    rotateOwnSenderKey: vi.fn(async () => undefined),
    shareOwnKeyWithUser: vi.fn(async () => undefined),
    requestCatchUp: vi.fn(async () => undefined),
  };
  const currentMik = new Map<string, Uint8Array>();
  const notices: { text: string; key: string }[] = [];
  const guard = new GroupMikGuard({
    groupStore,
    currentMik: async (u) => currentMik.get(u) ?? null,
    localUserId: () => me.userId,
    notice: async (_g, text, key) => {
      if (!notices.some((n) => n.key === key)) notices.push({ text, key });
    },
  });
  const warnings: { kind: string; epoch: number }[] = [];
  const left: { userId: string; epoch: number }[] = [];
  let signers: User[] = [];
  const sync = new GroupSyncService({
    groupsApi: {
      listMine: async () => ({ items: [], nextCursor: null }),
      listMembers: async () => server.members,
      listMembership: async () => server.chain,
    },
    groupStore,
    senderKeys,
    localUserId: () => me.userId,
    membershipSignerKey: () => keys(signers, opts.gone).lookup,
    onMembershipWarning: async (_g, info) => {
      warnings.push({ kind: info.kind, epoch: info.epoch });
    },
    onMembersLeft: async (_g, d) => {
      left.push(...d);
    },
    mikGuard: guard,
  });
  const list = (...users: User[]) => {
    server.members = users.map((u) => ({ userId: u.userId, username: u.userId.slice(0, 6), role: "member", joinedAt: new Date().toISOString(), leftAt: null }));
  };
  return { groupId, server, groupStore, senderKeys, currentMik, notices, warnings, left, sync, list, guard, setSigners: (u: User[]) => (signers = u) };
}

describe("GroupSyncService round 2b", () => {
  it("a member whose current identity key differs from the signed pin is withheld and our key rotates", async () => {
    const [a, me, b] = [user(), user(), user()];
    const t = setup(me);
    t.setSigners([a]);
    const ch = chainBuilder(t.groupId);
    ch.genesis(a, [me, b]);
    t.server.chain = ch.served();
    t.list(a, me, b);
    t.currentMik.set(a.userId, a.mik);
    t.currentMik.set(b.userId, b.mik);
    await t.sync.syncGroup(t.groupId);
    expect(t.senderKeys.rotateOwnSenderKey).not.toHaveBeenCalled();

    t.currentMik.set(b.userId, crypto.getRandomValues(new Uint8Array(32))); // b's key changed
    const r = await t.sync.syncGroup(t.groupId);
    expect(r.rotated).toBe(true);
    const row = (await t.groupStore.listMembers(t.groupId, true)).find((m) => m.userId === b.userId);
    expect(row?.mikMismatch).toBe(true);
    expect(t.notices.filter((n) => n.key.startsWith("gmik:"))).toHaveLength(1);
    await t.sync.syncGroup(t.groupId); // no second line, no second rotation
    expect(t.notices.filter((n) => n.key.startsWith("gmik:"))).toHaveLength(1);
    expect(t.senderKeys.rotateOwnSenderKey).toHaveBeenCalledTimes(1);
  });

  it("writes a 'left' line only for a signed leave, not for a removal", async () => {
    const [a, me, b, c] = [user(), user(), user(), user()];
    const t = setup(me);
    t.setSigners([a, b]);
    const ch = chainBuilder(t.groupId);
    ch.genesis(a, [me, b, c]);
    t.server.chain = ch.served();
    t.list(a, me, b, c);
    await t.sync.syncGroup(t.groupId);
    ch.leave(b, null);
    ch.remove(a, c);
    t.server.chain = ch.served();
    t.list(a, me);
    await t.sync.syncGroup(t.groupId);
    expect(t.left).toEqual([{ userId: b.userId, epoch: 2 }]);
  });

  it("a higher epoch from a member triggers a refetch; nothing is flagged when the server delivers it", async () => {
    const [a, me, c] = [user(), user(), user()];
    const t = setup(me);
    t.setSigners([a]);
    const ch = chainBuilder(t.groupId);
    ch.genesis(a, [me]);
    t.server.chain = ch.served();
    t.list(a, me);
    await t.sync.syncGroup(t.groupId);
    ch.add(a, c);
    t.server.chain = ch.served();
    t.list(a, me, c);
    const head = { epoch: 2, hash: membershipHash(ch.ops[1]!.body) };
    expect(await t.sync.handlePeerMembershipHead(t.groupId, a.userId, head)).toBe("refetched");
    expect((await t.groupStore.getGroup(t.groupId))?.membershipEpoch).toBe(2);
    expect(t.warnings).toEqual([]);
    expect(await t.sync.handlePeerMembershipHead(t.groupId, a.userId, head)).toBe("ok");
  });

  it("warns once when the server keeps hiding a newer epoch a member reported", async () => {
    const [a, me, c] = [user(), user(), user()];
    const t = setup(me);
    t.setSigners([a]);
    const ch = chainBuilder(t.groupId);
    ch.genesis(a, [me]);
    t.server.chain = ch.served();
    t.list(a, me);
    await t.sync.syncGroup(t.groupId);
    ch.add(a, c); // the server does not hand this one to us
    const head = { epoch: 2, hash: membershipHash(ch.ops[1]!.body) };
    expect(await t.sync.handlePeerMembershipHead(t.groupId, a.userId, head)).toBe("hidden_changes");
    expect(await t.sync.handlePeerMembershipHead(t.groupId, a.userId, head)).toBe("ignored");
    expect(t.warnings).toEqual([{ kind: "hidden_changes", epoch: 2 }]);
  });

  it("warns when a member's statement at the same epoch differs from ours", async () => {
    const [a, me, c, d] = [user(), user(), user(), user()];
    const t = setup(me);
    t.setSigners([a]);
    const ours = chainBuilder(t.groupId);
    ours.genesis(a, [me]);
    ours.add(a, c);
    t.server.chain = ours.served();
    t.list(a, me, c);
    await t.sync.syncGroup(t.groupId);
    const theirs = chainBuilder(t.groupId);
    theirs.genesis(a, [me]);
    theirs.add(a, d);
    expect(await t.sync.handlePeerMembershipHead(t.groupId, a.userId, { epoch: 2, hash: membershipHash(theirs.ops[1]!.body) })).toBe("diverged");
    expect(t.warnings).toEqual([{ kind: "diverged", epoch: 2 }]);
    // Same head as ours → fine.
    expect(await t.sync.handlePeerMembershipHead(t.groupId, a.userId, { epoch: 2, hash: membershipHash(ours.ops[1]!.body) })).toBe("ok");
  });

  it("first sync flags recent statements signed by a device its owner has since removed", async () => {
    const [a, me] = [user(), user()];
    const t = setup(me, { gone: new Set([a.deviceId]) });
    t.setSigners([a]);
    const ch = chainBuilder(t.groupId);
    ch.genesis(a, [me]);
    t.server.chain = ch.served();
    t.list(a, me);
    const r = await t.sync.syncGroup(t.groupId);
    expect(r.joined).toBe(true); // still accepted (verified against the cited version)
    expect(t.warnings).toEqual([{ kind: "stale_signer", epoch: 1 }]);
  });
});
