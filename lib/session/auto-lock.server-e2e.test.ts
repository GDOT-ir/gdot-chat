/**
 * Phase 2 round 5 end to end over the real relay: locking the app (what auto-lock does) never
 * loses or exposes messages. While locked nothing is pulled or stored; messages that arrive in
 * that time wait on the server and are delivered and readable after the unlock — 1:1 and group;
 * what the sender had not yet had receipted stays in its outbox across a lock, is delivered after
 * the unlock and is then receipted. Fresh accounts and group per test.
 * The app lock is process-wide here (like the real app's single lock), so each test unlocks again
 * in `finally`.
 */
import { afterEach, describe, expect, it } from "vitest";

import { ensureConversation } from "@/lib/auth/start-conversation";
import { appLockStore } from "@/lib/session/app-lock-store";
import { runLockShutdown } from "@/lib/session/lock-shutdown";
import { createClientStack, pumpAll, type ClientStack } from "@/lib/test/server-e2e/client-stack";

const T = 180_000;
const unique = (who: string) => `${who}-${crypto.randomUUID()}`;
const directTexts = (s: ClientStack) => [...s.messageStore.messages.values()].filter((m) => m.direction === "incoming").map((m) => m.plaintext);

async function lockApp(stacks: ClientStack[]) {
  appLockStore.lock();
  for (const s of stacks) await runLockShutdown({ stopSync: () => s.syncService.stop(), closeDb: async () => undefined });
}
const unlockApp = () => appLockStore.unlock();

afterEach(() => unlockApp());

async function group(creator: ClientStack, members: ClientStack[]) {
  const g = await creator.groupsApi.create({ memberUserIds: members.map((m) => m.userId) });
  await creator.groupSyncService.syncGroup(g.id, g);
  for (const m of members) await m.syncService.syncGroups();
  await pumpAll([creator, ...members]);
  return g.id;
}

async function directConv(from: ClientStack, to: ClientStack) {
  return ensureConversation({ conversationStore: from.conversationStore, peerUserId: to.userId, peerUsername: to.username, peerDeviceId: to.deviceId });
}

describe("lock and unlock around incoming messages (server E2E)", () => {
  it(
    "messages that arrive while the app is locked are held by the server and read after the unlock — 1:1 and group",
    async () => {
      const alice = await createClientStack("allock-a");
      const bob = await createClientStack("allock-b");
      const gid = await group(bob, [alice]);
      const conv = await directConv(bob, alice);
      await directConv(alice, bob);

      const warm1 = unique("warm-1to1");
      await bob.syncService.sendOutgoing(conv.id, warm1);
      await pumpAll([alice, bob]);
      expect(directTexts(alice)).toContain(warm1);

      // Alice's app locks (auto-lock). Bob keeps writing.
      await lockApp([alice]);
      const during1 = unique("during-1to1");
      const duringG = unique("during-group");
      await bob.syncService.sendOutgoing(conv.id, during1);
      await bob.syncService.sendGroupOutgoing(gid, duringG);
      await alice.syncService.pullPending();
      await pumpAll([alice]);
      // Locked: nothing was pulled, decrypted or stored.
      expect(directTexts(alice)).not.toContain(during1);
      expect(alice.groupTexts(gid)).not.toContain(duringG);
      expect((await alice.messagesApi.getPending()).length).toBeGreaterThan(0);

      unlockApp();
      await pumpAll([alice, bob]);
      expect(directTexts(alice)).toContain(during1);
      expect(alice.groupTexts(gid)).toContain(duringG);
      expect((await alice.messagesApi.getPending()).length).toBe(0);
      // No duplicates from the held delivery.
      expect(directTexts(alice).filter((t) => t === during1)).toHaveLength(1);
      expect(alice.groupTexts(gid).filter((t) => t === duringG)).toHaveLength(1);
    },
    T,
  );

  it(
    "a lock between sending and the receipt loses nothing: the outbox entries survive, are delivered after the unlock and then receipted — 1:1 and group",
    async () => {
      const alice = await createClientStack("allock-oa");
      const bob = await createClientStack("allock-ob");
      const gid = await group(bob, [alice]);
      const conv = await directConv(bob, alice);
      await directConv(alice, bob);

      // Bob sends; Alice has not pulled, so there is no receipt yet: pending in Bob's outbox.
      const m1 = unique("out-1to1");
      const mg = unique("out-group");
      await bob.syncService.sendOutgoing(conv.id, m1);
      await bob.syncService.sendGroupOutgoing(gid, mg);
      const pendingNow = async () => ({
        direct: (await bob.stores.outboxStore.listPendingForConversation(conv.id, Date.now())).map((e) => e.clientMessageId).sort(),
        group: (await bob.stores.outboxStore.listPendingGroups(Date.now())).map((e) => e.clientMessageId).sort(),
      });
      const pendingBefore = await pendingNow();
      expect(pendingBefore.direct).toHaveLength(1);
      expect(pendingBefore.group).toHaveLength(1);

      // Both phones lock: sync stops, nothing moves, nothing is dropped.
      await lockApp([alice, bob]);
      await pumpAll([alice, bob]);
      expect(await pendingNow()).toEqual(pendingBefore);
      expect(directTexts(alice)).not.toContain(m1);

      unlockApp();
      await pumpAll([alice, bob]);
      expect(directTexts(alice)).toContain(m1);
      expect(alice.groupTexts(gid)).toContain(mg);
      // The 1:1 receipt came back: nothing is left pending for that chat. (Group entries are kept
      // by the app until they expire, with or without a lock — they were only required to survive.)
      await pumpAll([alice, bob]);
      expect(await bob.stores.outboxStore.listPendingForConversation(conv.id, Date.now())).toEqual([]);
      expect((await bob.stores.outboxStore.listPendingGroups(Date.now())).some((e) => e.clientMessageId)).toBe(true);
    },
    T,
  );
});
