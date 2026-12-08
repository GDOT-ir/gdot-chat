/**
 * BUG-08 (server E2E): opening the app after being offline still picks up every group message,
 * membership change and sender key, while the sender-key catch-up only does what is missing.
 * "Offline" = the phone does not pull or sync; "open" = SyncService.catchUpGroupsOnOpen() (what
 * start() runs) followed by inbox pulls. Fresh accounts and group per test.
 * Run with: npm run test:server-e2e
 */
import { describe, expect, it } from "vitest";

import { createClientStack, pumpAll, type ClientStack } from "@/lib/test/server-e2e/client-stack";

const T = 180_000;

async function syncedGroup(creator: ClientStack, members: ClientStack[]) {
  const group = await creator.groupsApi.create({ memberUserIds: members.map((m) => m.userId) });
  await creator.groupSyncService.syncGroup(group.id, group);
  for (const m of members) await m.syncService.syncGroups();
  await pumpAll([creator, ...members]);
  return group.id;
}

const msg = (who: string) => `${who}-${crypto.randomUUID()}`;

async function openApp(s: ClientStack, others: ClientStack[]) {
  const r = await s.syncService.catchUpGroupsOnOpen();
  await pumpAll([s, ...others]);
  return r;
}

const activeMembers = async (s: ClientStack, groupId: string) =>
  (await s.groupStore.listMembers(groupId, true)).map((m) => m.userId).sort();

describe("server-e2e: group catch-up on app open (BUG-08)", () => {
  it(
    "offline phone gets every message, member add / remove and new key on open; second open posts nothing",
    async () => {
      const alice = await createClientStack("open-alice");
      const bob = await createClientStack("open-bob");
      const carol = await createClientStack("open-carol");
      const dave = await createClientStack("open-dave");
      const groupId = await syncedGroup(alice, [bob, carol]);
      const warm = msg("warm");
      await bob.syncService.sendGroupOutgoing(groupId, warm);
      await pumpAll([alice, bob, carol]);
      expect(alice.groupTexts(groupId)).toContain(warm);

      // Bob closes the app. Meanwhile: messages, Dave added (he talks), Carol removed (rotation).
      const online = [alice, carol, dave];
      const m1 = msg("alice");
      await alice.syncService.sendGroupOutgoing(groupId, m1);
      const m2 = msg("carol");
      await carol.syncService.sendGroupOutgoing(groupId, m2);
      await alice.groupsApi.addMembers(groupId, [dave.userId]);
      await alice.groupSyncService.syncGroup(groupId);
      await carol.groupSyncService.syncGroup(groupId);
      await dave.syncService.syncGroups();
      await pumpAll(online);
      const m3 = msg("dave");
      await dave.syncService.sendGroupOutgoing(groupId, m3);
      await alice.groupsApi.removeMember(groupId, carol.userId);
      for (const s of online) await s.groupSyncService.syncGroup(groupId).catch(() => undefined);
      await pumpAll(online);
      const m4 = msg("alice-after-remove");
      await alice.syncService.sendGroupOutgoing(groupId, m4);
      await pumpAll(online);

      // Bob opens the app.
      await openApp(bob, online);
      expect(await activeMembers(bob, groupId)).toEqual([alice.userId, bob.userId, dave.userId].sort());
      expect(bob.groupTexts(groupId)).toEqual(expect.arrayContaining([m1, m2, m3, m4]));

      // Bob's next message reaches the current members only, Dave included.
      const m5 = msg("bob-back");
      await bob.syncService.sendGroupOutgoing(groupId, m5);
      await pumpAll([alice, bob, carol, dave]);
      expect(alice.groupTexts(groupId)).toContain(m5);
      expect(dave.groupTexts(groupId)).toContain(m5);
      expect(carol.groupTexts(groupId)).not.toContain(m5);

      // Second open with nothing new: no key shared, nothing asked, nothing arrives elsewhere.
      const marks = [alice, dave].map((s) => s.controlLog.length);
      const again = await openApp(bob, [alice, dave]);
      expect(again).toEqual([{ groupId, shared: 0, requested: 0 }]);
      expect([alice, dave].map((s) => s.controlLog.length)).toEqual(marks);
      const m6 = msg("still-works");
      await dave.syncService.sendGroupOutgoing(groupId, m6);
      await pumpAll([alice, bob, dave]);
      expect(bob.groupTexts(groupId)).toContain(m6);
    },
    T,
  );

  it(
    "a member's new device linked while we were offline: open gets its key, gives it ours (no re-share to the phone), it reads us",
    async () => {
      const alice = await createClientStack("open2-alice");
      const bob = await createClientStack("open2-bob");
      const groupId = await syncedGroup(alice, [bob]);

      // Bob offline. Alice links a tablet; it joins the group and talks.
      const aliceTab = await createClientStack("open2-alice-tab", { linkFrom: alice });
      await alice.peerDirectory.verifiedDevices(alice.userId, { force: true });
      await aliceTab.syncService.syncGroups();
      await pumpAll([alice, aliceTab]);
      const fromTab = msg("tablet");
      await aliceTab.syncService.sendGroupOutgoing(groupId, fromTab);
      await pumpAll([alice, aliceTab]);

      await bob.peerDirectory.verifiedDevices(alice.userId, { force: true });
      const marksAlicePhone = alice.controlLog.length;
      const r = await openApp(bob, [alice, aliceTab]);
      expect(bob.groupTexts(groupId)).toContain(fromTab);
      // The tablet's key and its request were already in Bob's inbox: open applies them first
      // (the reply gives the tablet Bob's key) and has nothing left to share or ask.
      expect(r).toEqual([{ groupId, shared: 0, requested: 0 }]);
      expect(await bob.senderKeyStore.get(groupId, alice.userId, aliceTab.deviceId)).not.toBeNull();
      expect(
        alice.controlLog
          .slice(marksAlicePhone)
          .filter((c) => c.ctx.senderUserId === bob.userId && "kind" in c.outcome && c.outcome.kind === "distribution"),
      ).toHaveLength(0);

      const fromBob = msg("bob");
      await bob.syncService.sendGroupOutgoing(groupId, fromBob);
      await pumpAll([alice, aliceTab, bob]);
      expect(aliceTab.groupTexts(groupId)).toContain(fromBob);
      expect(alice.groupTexts(groupId)).toContain(fromBob);
    },
    T,
  );

  it(
    "an open right after a reinstall-like empty log does one full share, then goes quiet",
    async () => {
      const alice = await createClientStack("open3-alice");
      const bob = await createClientStack("open3-bob");
      const groupId = await syncedGroup(alice, [bob]);
      bob.senderKeyShareLog.store.clear(); // e.g. first start after this update

      const first = await openApp(bob, [alice]);
      expect(first[0]!.shared).toBe(1); // Alice's phone
      const second = await openApp(bob, [alice]);
      expect(second).toEqual([{ groupId, shared: 0, requested: 0 }]);
      const m = msg("bob");
      await bob.syncService.sendGroupOutgoing(groupId, m);
      await pumpAll([alice, bob]);
      expect(alice.groupTexts(groupId)).toContain(m);
    },
    T,
  );
});
