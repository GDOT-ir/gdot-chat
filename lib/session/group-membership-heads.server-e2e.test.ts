/**
 * Server E2E (round 2b): members' messages carry their signed member-list head. A phone that
 * learns of a newer list fetches it; if the server keeps hiding it, the phone warns once. A signed
 * leave gives the remaining members a "left" line without the leaver posting anything.
 * Real client stacks against the real API + Postgres; fresh users and group per test.
 */
import { describe, expect, inject, it, vi } from "vitest";

import { HIDDEN_CHANGES_TEXT } from "@/lib/session/group-membership-notices";
import { createClientStack, hideGroupMembership, pumpAll, type ClientStack } from "@/lib/test/server-e2e/client-stack";

const T = 120_000;
const apiUrl = () => inject("apiUrl");
const msg = (p: string) => `${p}-${crypto.randomUUID()}`;

async function signedGroup(creator: ClientStack, members: ClientStack[]) {
  const group = await creator.groupsApi.create({ memberUserIds: members.map((m) => m.userId) });
  await creator.groupSyncService.syncGroup(group.id, group);
  for (const m of members) await m.syncService.syncGroups();
  await pumpAll([creator, ...members]);
  return group.id;
}

const epochOf = async (s: ClientStack, groupId: string) => (await s.groupStore.getGroup(groupId))?.membershipEpoch ?? 0;
const allLines = (s: ClientStack, groupId: string) =>
  [...s.messageStore.messages.values()].filter((m) => m.conversationId === groupId).map((m) => m.plaintext);

describe("membership heads in group messages (server E2E)", () => {
  it(
    "a newer member list reported by a member is fetched, with no warning",
    async () => {
      const alice = await createClientStack("head-alice");
      const bob = await createClientStack("head-bob");
      const dave = await createClientStack("head-dave");
      const groupId = await signedGroup(alice, [bob]);
      expect(await epochOf(bob, groupId)).toBe(1);

      await alice.groupsApi.addMembers(groupId, [dave.userId]);
      await alice.groupSyncService.syncGroup(groupId);
      expect(await epochOf(alice, groupId)).toBe(2);
      // Bob has not synced the group; Alice's next message tells him about epoch 2.
      const m = msg("alice");
      await alice.syncService.sendGroupOutgoing(groupId, m);
      await pumpAll([alice, bob]);
      expect(bob.groupTexts(groupId)).toContain(m);
      await vi.waitFor(async () => expect(await epochOf(bob, groupId)).toBe(2), { timeout: 10_000 });
      expect((await bob.groupStore.listMembers(groupId, true)).some((r) => r.userId === dave.userId)).toBe(true);
      expect(bob.membershipWarnings).toEqual([]);
    },
    T,
  );

  it(
    "when the server keeps hiding the newer list from one member, that member warns once",
    async () => {
      const alice = await createClientStack("hide-alice");
      const bob = await createClientStack("hide-bob");
      const dave = await createClientStack("hide-dave");
      const groupId = await signedGroup(alice, [bob]);
      await hideGroupMembership(apiUrl(), groupId, bob.userId, 1);
      try {
        await alice.groupsApi.addMembers(groupId, [dave.userId]);
        await alice.groupSyncService.syncGroup(groupId);
        for (const p of ["one", "two"]) {
          await alice.syncService.sendGroupOutgoing(groupId, msg(p));
          await pumpAll([alice, bob]);
        }
        await vi.waitFor(() => expect(bob.membershipWarnings.filter((w) => w.kind === "hidden_changes")).toHaveLength(1), { timeout: 10_000 });
        expect(bob.membershipWarnings[0]).toMatchObject({ groupId, epoch: 2 });
        expect(allLines(bob, groupId).filter((t) => t === HIDDEN_CHANGES_TEXT)).toHaveLength(1);
        expect(await epochOf(bob, groupId)).toBe(1);
        expect(alice.membershipWarnings).toEqual([]);
      } finally {
        await hideGroupMembership(apiUrl(), groupId, bob.userId, null);
      }
      // Once the server serves it again, Bob catches up.
      await bob.groupSyncService.syncGroup(groupId);
      expect(await epochOf(bob, groupId)).toBe(2);
    },
    T,
  );

  it(
    "a signed leave gives the remaining members one 'left' line; the leaver posts nothing",
    async () => {
      const alice = await createClientStack("left-alice");
      const bob = await createClientStack("left-bob");
      const carol = await createClientStack("left-carol");
      const groupId = await signedGroup(alice, [bob, carol]);
      const before = carol.groupOwnTexts(groupId).length;
      await carol.groupsApi.leave(groupId);
      for (const s of [alice, bob]) {
        await s.groupSyncService.syncGroup(groupId);
        await s.groupSyncService.syncGroup(groupId); // second sync: no duplicate line
      }
      await pumpAll([alice, bob, carol]);
      for (const s of [alice, bob]) {
        const lines = allLines(s, groupId).filter((t) => /left the group/.test(t));
        expect(lines).toHaveLength(1);
        expect(lines[0]).toContain(carol.username);
        expect((await s.groupStore.listMembers(groupId, true)).some((r) => r.userId === carol.userId)).toBe(false);
      }
      expect(carol.groupOwnTexts(groupId).length).toBe(before);
    },
    T,
  );
});
