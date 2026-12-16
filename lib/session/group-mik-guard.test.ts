/**
 * Round 2b: pinned (signed chain) vs current master identity key of group members.
 * Fresh store, ids and keys per test.
 */
import { describe, expect, it, vi } from "vitest";

import { MemoryGroupStore, type LocalGroupMember } from "@/lib/db/group-store";
import { GroupMikGuard } from "@/lib/session/group-mik-guard";

const key = () => crypto.getRandomValues(new Uint8Array(32));

async function setup() {
  const groupStore = new MemoryGroupStore();
  const groupId = crypto.randomUUID();
  const me = crypto.randomUUID();
  const current = new Map<string, Uint8Array | null>();
  const notice = vi.fn(async (_g: string, _t: string, _k: string) => undefined);
  const guard = new GroupMikGuard({
    groupStore,
    currentMik: async (u) => current.get(u) ?? null,
    localUserId: () => me,
    notice,
  });
  const member = async (o: Partial<LocalGroupMember> = {}) => {
    const row: LocalGroupMember = {
      groupId,
      userId: crypto.randomUUID(),
      username: "mina",
      role: "member",
      joinedAt: 1,
      leftAt: null,
      authState: "member",
      pinnedMik: key(),
      ...o,
    };
    await groupStore.upsertMember(row);
    return row;
  };
  const row = async (userId: string) => (await groupStore.listMembers(groupId, false)).find((m) => m.userId === userId)!;
  return { groupStore, groupId, me, current, notice, guard, member, row };
}

describe("GroupMikGuard", () => {
  it("a matching key is fine and writes nothing", async () => {
    const t = await setup();
    const m = await t.member();
    t.current.set(m.userId, m.pinnedMik!.slice());
    expect(await t.guard.checkMember(t.groupId, m.userId)).toEqual({ result: "ok", newMismatch: false });
    expect(t.notice).not.toHaveBeenCalled();
    expect((await t.row(m.userId)).mikMismatch).toBe(false);
  });

  it("a different current key is flagged once, with one deduped line, and never re-pinned", async () => {
    const t = await setup();
    const m = await t.member();
    const other = key();
    t.current.set(m.userId, other);
    expect(await t.guard.checkGroup(t.groupId)).toEqual([m.userId]);
    expect(await t.guard.checkGroup(t.groupId)).toEqual([]); // still mismatched, not "new"
    expect(t.notice).toHaveBeenCalledTimes(1);
    expect(t.notice.mock.calls[0]![1]).toMatch(/identity key is not the one/);
    expect(t.notice.mock.calls[0]![2]).toContain(`gmik:${t.groupId}:${m.userId}:`);
    const r = await t.row(m.userId);
    expect(r.mikMismatch).toBe(true);
    expect(Array.from(r.pinnedMik!)).toEqual(Array.from(m.pinnedMik!));
    expect(r.acceptedMik).toBeNull();
  });

  it("an unknown current key changes nothing", async () => {
    const t = await setup();
    const m = await t.member();
    expect(await t.guard.checkMember(t.groupId, m.userId)).toEqual({ result: "unknown", newMismatch: false });
    expect((await t.row(m.userId)).mikMismatch).toBe(false);
  });

  it("accept records the user's choice; a later different key is flagged again", async () => {
    const t = await setup();
    const m = await t.member();
    const k2 = key();
    t.current.set(m.userId, k2);
    await t.guard.checkGroup(t.groupId);
    expect(await t.guard.accept(m.userId)).toEqual([t.groupId]);
    let r = await t.row(m.userId);
    expect(r.mikMismatch).toBe(false);
    expect(Array.from(r.acceptedMik!)).toEqual(Array.from(k2));
    expect(Array.from(r.pinnedMik!)).toEqual(Array.from(m.pinnedMik!)); // chain pin untouched
    expect(await t.guard.checkGroup(t.groupId)).toEqual([]);
    const k3 = key();
    t.current.set(m.userId, k3);
    expect(await t.guard.checkGroup(t.groupId)).toEqual([m.userId]);
    expect(t.notice).toHaveBeenCalledTimes(2);
    r = await t.row(m.userId);
    expect(r.mikMismatch).toBe(true);
  });

  it("ignores myself, quarantined and legacy (unpinned) rows", async () => {
    const t = await setup();
    const self = await t.member({ userId: t.me });
    const ghost = await t.member({ authState: "quarantine" });
    const legacy = await t.member({ authState: "legacy", pinnedMik: null });
    for (const u of [self, ghost, legacy]) t.current.set(u.userId, key());
    expect(await t.guard.checkGroup(t.groupId)).toEqual([]);
    expect(await t.guard.checkMember(t.groupId, ghost.userId)).toEqual({ result: "ok", newMismatch: false });
    expect(t.notice).not.toHaveBeenCalled();
  });
});
