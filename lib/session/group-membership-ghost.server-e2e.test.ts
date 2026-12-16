/**
 * Server E2E (Phase 3 round 2): a malicious server adds a "ghost" member row with no signed
 * membership statement. Real client stacks against the real API + Postgres; fresh users per test.
 * The ghost must decrypt nothing, stay quarantined on every sync, and the real members keep
 * talking. Run with: npm run test:server-e2e
 */
import { describe, expect, inject, it } from "vitest";

import { addGhostGroupMember, createClientStack, pumpAll, type ClientStack } from "@/lib/test/server-e2e/client-stack";

const T = 120_000;
const apiUrl = () => inject("apiUrl");

async function signedGroup(creator: ClientStack, members: ClientStack[]) {
  const group = await creator.groupsApi.create({ memberUserIds: members.map((m) => m.userId) });
  await creator.groupSyncService.syncGroup(group.id, group);
  for (const m of members) await m.syncService.syncGroups();
  await pumpAll([creator, ...members]);
  return group.id;
}

describe("signed group membership (server E2E)", () => {
  it(
    "a ghost member the server adds without a signature decrypts nothing and stays quarantined",
    async () => {
      const alice = await createClientStack("alice");
      const bob = await createClientStack("bob");
      const mallory = await createClientStack("mallory");
      const groupId = await signedGroup(alice, [bob]);
      expect((await alice.groupStore.getGroup(groupId))?.membershipConfirmed).toBe(true);
      expect((await bob.groupStore.listMembershipOps!(groupId)).length).toBe(1);

      await addGhostGroupMember(apiUrl(), groupId, mallory.userId);
      // The server now lists mallory as a member…
      expect((await alice.groupsApi.listMembers(groupId)).some((m) => m.userId === mallory.userId && !m.leftAt)).toBe(true);

      for (let round = 0; round < 2; round++) {
        await alice.groupSyncService.syncGroup(groupId);
        await bob.groupSyncService.syncGroup(groupId);
        await mallory.syncService.syncGroups();
        await pumpAll([alice, bob, mallory]);
        for (const s of [alice, bob]) {
          const active = await s.groupStore.listMembers(groupId, true);
          expect(active.map((m) => m.userId).sort()).toEqual([alice.userId, bob.userId].sort());
          const row = (await s.groupStore.listMembers(groupId, false)).find((m) => m.userId === mallory.userId);
          expect(row?.authState).toBe("quarantine");
        }
      }
      // …but the verified chain does not include her, so her own phone does not treat her as in.
      expect((await mallory.groupStore.listMembers(groupId, true)).some((m) => m.userId === mallory.userId)).toBe(false);

      const secret = "secret-" + crypto.randomUUID();
      await alice.syncService.sendGroupOutgoing(groupId, secret);
      const fromBob = "bob-" + crypto.randomUUID();
      await bob.syncService.sendGroupOutgoing(groupId, fromBob);
      await pumpAll([alice, bob, mallory]);
      expect(bob.groupTexts(groupId)).toContain(secret);
      expect(alice.groupTexts(groupId)).toContain(fromBob);
      expect(mallory.groupTexts(groupId)).not.toContain(secret);
      expect(mallory.groupTexts(groupId)).not.toContain(fromBob);
      expect(await mallory.senderKeyStore.get(groupId, alice.userId, alice.deviceId)).toBeFalsy();
    },
    T,
  );
});
