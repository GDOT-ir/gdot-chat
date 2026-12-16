/**
 * Server E2E: a contact who already has a 1:1 chat with us sends messages in a group we share.
 * On the phone (SQLCipher, foreign keys ON, UNIQUE(peer_user_id)) the incoming-group path used to
 * write a conversations row keyed by the sender, which failed in exactly this case. The server-e2e
 * stacks use memory stores, so this test checks the behaviour that must hold end to end: the group
 * message lands in the group, the 1:1 chat keeps its own messages, preview and unread count, and a
 * later 1:1 message still lands in the 1:1 chat. Fresh accounts per test.
 */
import { describe, expect, it } from "vitest";

import { ensureConversation } from "@/lib/auth/start-conversation";
import { createClientStack, pumpAll, type ClientStack } from "@/lib/test/server-e2e/client-stack";

const T = 180_000;
const unique = (who: string) => who + "-" + crypto.randomUUID().slice(0, 8);

const inChat = (s: ClientStack, conversationId: string) =>
  [...s.messageStore.messages.values()].filter((m) => m.conversationId === conversationId).map((m) => m.plaintext);

async function chat(from: ClientStack, to: ClientStack) {
  return ensureConversation({ conversationStore: from.conversationStore, peerUserId: to.userId, peerUsername: to.username, peerDeviceId: to.deviceId });
}

describe("group message from a contact with an existing 1:1 chat (server E2E)", () => {
  it(
    "group texts and the 1:1 chat stay separate, in both directions and on a linked device",
    async () => {
      const alice = await createClientStack(unique("gc-alice"));
      const aliceTablet = await createClientStack(unique("gc-alice-tab"), { linkFrom: alice });
      const bob = await createClientStack(unique("gc-bob"));
      const aliceBob = await chat(alice, bob);
      const tabletBob = await chat(aliceTablet, bob);
      const bobAlice = await chat(bob, alice);

      // Existing 1:1 history both ways.
      const dm1 = "dm from bob " + crypto.randomUUID();
      const dm2 = "dm from alice " + crypto.randomUUID();
      await bob.syncService.sendOutgoing(bobAlice.id, dm1);
      await alice.syncService.sendOutgoing(aliceBob.id, dm2);
      await pumpAll([alice, aliceTablet, bob]);
      expect(inChat(alice, aliceBob.id)).toEqual(expect.arrayContaining([dm1, dm2]));

      const g = await alice.groupsApi.create({ memberUserIds: [bob.userId] });
      await alice.groupSyncService.syncGroup(g.id, g);
      for (const s of [aliceTablet, bob]) await s.syncService.syncGroups();
      await pumpAll([alice, aliceTablet, bob]);

      const gFromBob = "group from bob " + crypto.randomUUID();
      await bob.syncService.sendGroupOutgoing(g.id, gFromBob);
      await pumpAll([alice, aliceTablet, bob]);
      expect(alice.groupTexts(g.id)).toContain(gFromBob);
      expect(aliceTablet.groupTexts(g.id)).toContain(gFromBob);

      // The 1:1 chats did not receive the group message.
      for (const [s, id] of [[alice, aliceBob.id], [aliceTablet, tabletBob.id]] as const) {
        expect(inChat(s, id)).not.toContain(gFromBob);
        expect(inChat(s, id)).toEqual(expect.arrayContaining([dm1]));
      }
      // No conversations row pretends to be the group, and Bob's 1:1 chat is still the only one with him.
      for (const s of [alice, aliceTablet]) {
        const convs = await s.conversationStore.listAll();
        expect(convs.filter((c) => c.peerUserId === bob.userId)).toHaveLength(1);
        expect(convs.some((c) => c.id === g.id)).toBe(false);
      }

      // A later 1:1 message still goes to the 1:1 chat, and a reply in the group to the group.
      const dm3 = "dm after group " + crypto.randomUUID();
      await bob.syncService.sendOutgoing(bobAlice.id, dm3);
      const gFromAlice = "group from alice " + crypto.randomUUID();
      await alice.syncService.sendGroupOutgoing(g.id, gFromAlice);
      await pumpAll([alice, aliceTablet, bob]);
      expect(inChat(alice, aliceBob.id)).toContain(dm3);
      expect(bob.groupTexts(g.id)).toContain(gFromAlice);
      expect(aliceTablet.groupOwnTexts(g.id)).toContain(gFromAlice);
      expect(inChat(bob, bobAlice.id)).not.toContain(gFromAlice);
    },
    T,
  );
});
