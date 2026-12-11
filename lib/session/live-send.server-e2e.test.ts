/**
 * Milestones 1 + 2 against the real API + Postgres (server E2E): rapid back-and-forth chatting.
 *   - optimistic send: every message is stored (pending) the moment it is queued, before the
 *     network round trip; queued sends go out one at a time in tap order;
 *   - receipts run in the background and still turn every outgoing message "delivered";
 *   - a pull asked for while a send is on the wire is run right after it, not dropped;
 *   - the same for groups (1:1 ⇄ group parity).
 * Every test creates its own accounts, conversations and group.
 * Run with: npm run test:server-e2e
 */
import { describe, expect, it, vi } from "vitest";

import { ensureConversation } from "@/lib/auth/start-conversation";
import { createClientStack, pumpAll, type ClientStack } from "@/lib/test/server-e2e/client-stack";

const T = 180_000;

async function convWith(from: ClientStack, to: ClientStack) {
  return ensureConversation({
    conversationStore: from.conversationStore,
    peerUserId: to.userId,
    peerUsername: to.username,
    peerDeviceId: to.deviceId,
  });
}

const rows = (s: ClientStack, conversationId: string, direction: "incoming" | "outgoing") =>
  [...s.messageStore.messages.values()]
    .filter((m) => m.conversationId === conversationId && m.direction === direction)
    .sort((a, b) => a.createdAt - b.createdAt);

const texts = (label: string, n: number) =>
  Array.from({ length: n }, (_, i) => `${label}-${i}-${crypto.randomUUID()}`);

async function syncedGroup(creator: ClientStack, members: ClientStack[]) {
  const group = await creator.groupsApi.create({ memberUserIds: members.map((m) => m.userId) });
  await creator.groupSyncService.syncGroup(group.id, group);
  for (const m of members) await m.syncService.syncGroups();
  await pumpAll([creator, ...members]);
  return group.id;
}

describe("server-e2e: rapid chatting (optimistic send, background receipts)", () => {
  it(
    "1:1: both sides fire bursts at once; all stored instantly, delivered in order, all marked delivered",
    async () => {
      const alice = await createClientStack("rapid-alice");
      const bob = await createClientStack("rapid-bob");
      const aConv = await convWith(alice, bob);
      const bConv = await convWith(bob, alice);
      const fromAlice = texts("a", 6);
      const fromBob = texts("b", 6);

      const bobEvents: (readonly string[] | null)[] = [];
      const off = bob.syncService.onMessagesChanged((ids) => bobEvents.push(ids));

      // Interleaved taps on both phones, nobody waits for the network.
      const queued = [];
      for (let i = 0; i < 6; i++) {
        queued.push(await alice.syncService.enqueueOutgoing(aConv.id, fromAlice[i]!));
        queued.push(await bob.syncService.enqueueOutgoing(bConv.id, fromBob[i]!));
      }
      // Stored at once, in tap order, before any delivery finished.
      expect(rows(alice, aConv.id, "outgoing").map((m) => m.plaintext)).toEqual(fromAlice);
      expect(rows(bob, bConv.id, "outgoing").map((m) => m.plaintext)).toEqual(fromBob);

      await Promise.all(queued.map((q) => q.delivered));
      await pumpAll([alice, bob]);

      expect(rows(bob, bConv.id, "incoming").map((m) => m.plaintext)).toEqual(fromAlice);
      expect(rows(alice, aConv.id, "incoming").map((m) => m.plaintext)).toEqual(fromBob);
      // Receipts went out in the background and still reached the senders.
      await pumpAll([alice, bob]);
      expect(rows(alice, aConv.id, "outgoing").map((m) => m.status)).toEqual(fromAlice.map(() => "delivered"));
      expect(rows(bob, bConv.id, "outgoing").map((m) => m.status)).toEqual(fromBob.map(() => "delivered"));
      // The open chat screen would have been told about bob's incoming messages.
      expect(bobEvents.some((ids) => ids?.includes(bConv.id))).toBe(true);
      off();
    },
    T,
  );

  it(
    "1:1: a pull requested while a send is on the wire is not dropped — it runs right after",
    async () => {
      const alice = await createClientStack("defer-alice");
      const bob = await createClientStack("defer-bob");
      const aConv = await convWith(alice, bob);
      const bConv = await convWith(bob, alice);
      // Warm up the sessions both ways.
      await alice.syncService.sendOutgoing(aConv.id, `warm-${crypto.randomUUID()}`);
      await pumpAll([alice, bob]);
      await bob.syncService.sendOutgoing(bConv.id, `warm-${crypto.randomUUID()}`);
      await pumpAll([alice, bob]);

      const reply = `reply-${crypto.randomUUID()}`;
      await bob.syncService.sendOutgoing(bConv.id, reply); // waiting on the server for alice

      const q = await alice.syncService.enqueueOutgoing(aConv.id, `mine-${crypto.randomUUID()}`);
      void alice.syncService.pullPending(); // e.g. a push arrived during the send
      await q.delivered;
      // No further explicit pull: the deferred one picks the reply up.
      await vi.waitFor(
        () => expect(rows(alice, aConv.id, "incoming").map((m) => m.plaintext)).toContain(reply),
        { timeout: 15_000, interval: 100 },
      );
    },
    T,
  );

  it(
    "group: interleaved bursts from two members arrive complete and in each sender's order",
    async () => {
      const alice = await createClientStack("grapid-alice");
      const bob = await createClientStack("grapid-bob");
      const carol = await createClientStack("grapid-carol");
      const groupId = await syncedGroup(alice, [bob, carol]);
      const fromAlice = texts("ga", 5);
      const fromBob = texts("gb", 5);

      const queued = [];
      for (let i = 0; i < 5; i++) {
        queued.push(await alice.syncService.enqueueGroupOutgoing(groupId, fromAlice[i]!));
        queued.push(await bob.syncService.enqueueGroupOutgoing(groupId, fromBob[i]!));
      }
      expect(rows(alice, groupId, "outgoing").map((m) => m.plaintext)).toEqual(fromAlice);
      expect(rows(bob, groupId, "outgoing").map((m) => m.plaintext)).toEqual(fromBob);

      await Promise.all(queued.map((q) => q.delivered));
      await pumpAll([alice, bob, carol]);

      const atCarol = carol.groupTexts(groupId);
      expect(atCarol.filter((t) => t.startsWith("ga-"))).toEqual(fromAlice);
      expect(atCarol.filter((t) => t.startsWith("gb-"))).toEqual(fromBob);
      expect(alice.groupTexts(groupId)).toEqual(fromBob);
      expect(bob.groupTexts(groupId)).toEqual(fromAlice);
      expect(rows(alice, groupId, "outgoing").every((m) => m.status !== "failed" && m.status !== "pending")).toBe(true);
    },
    T,
  );
});
