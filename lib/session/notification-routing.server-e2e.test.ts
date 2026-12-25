/**
 * FEAT-26 follow-up server E2E test against the real API + Postgres.
 * Alice sends a 1:1 message and a group message to Bob; Bob's client decrypts both and posts
 * coalesced routed notifications through the native stub; consuming the opaque tokens resolves
 * to Bob's exact 1:1 conversation and group.
 */
import { describe, expect, it } from "vitest";

import { ensureConversation } from "@/lib/auth/start-conversation";
import { NOTIFICATION_TOKEN_REGEX } from "@/lib/db/notification-route-store";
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

describe("server-e2e: post-decrypt routed message notifications (FEAT-26 follow-up)", () => {
  it(
    "posts coalesced opaque-token notifications that resolve to the exact 1:1 chat and group",
    async () => {
      const alice = await createClientStack("notif-alice");
      const bob = await createClientStack("notif-bob");
      const aConv = await convWith(alice, bob);
      const bConv = await convWith(bob, alice);

      const group = await alice.groupsApi.create({ memberUserIds: [bob.userId] });
      await alice.groupSyncService.syncGroup(group.id, group);
      await bob.syncService.syncGroups();
      await pumpAll([alice, bob]);

      bob.postedNotifications.length = 0;

      // 1:1 text (sent twice to verify coalescing onto the same opaque tag).
      await alice.syncService.sendOutgoing(aConv.id, "secret dm 1");
      await alice.syncService.sendOutgoing(aConv.id, "secret dm 2");
      await pumpAll([alice, bob]);

      expect(bob.postedNotifications).toHaveLength(2);
      const dm1 = bob.postedNotifications[0]!;
      const dm2 = bob.postedNotifications[1]!;
      expect(dm1.title).toBe("GDOT-chat");
      expect(dm1.body).toBe("New encrypted message");
      expect(dm1.tag).toBe(dm2.tag);
      expect(dm1.tag).not.toContain(bConv.id);
      expect(dm1.replaceGenericPending).toBe(true);
      expect(dm2.token).toMatch(NOTIFICATION_TOKEN_REGEX);
      expect(await bob.notificationRouteStore.consume(dm2.token!)).toEqual({
        kind: "conversation",
        id: bConv.id,
      });

      // Group text parity.
      bob.postedNotifications.length = 0;
      await alice.syncService.sendGroupOutgoing(group.id, "secret group msg");
      await pumpAll([alice, bob]);

      expect(bob.postedNotifications).toHaveLength(1);
      const grp = bob.postedNotifications[0]!;
      expect(grp.title).toBe("GDOT-chat");
      expect(grp.body).toBe("New encrypted message");
      expect(grp.tag).not.toContain(group.id);
      expect(grp.tag).not.toBe(dm1.tag);
      expect(grp.replaceGenericPending).toBe(true);
      expect(grp.token).toMatch(NOTIFICATION_TOKEN_REGEX);
      expect(await bob.notificationRouteStore.consume(grp.token!)).toEqual({
        kind: "group",
        id: group.id,
      });
    },
    T,
  );
});
