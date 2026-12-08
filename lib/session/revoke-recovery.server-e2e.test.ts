/**
 * Round 7 (step 10) end to end over the real relay: a phone removed with the recovery code can no
 * longer read anything new — 1:1 or group — and every remaining member rotates its group sender
 * key (round-6 decision 2). The same holds when a contact's device key is rotated by its owner:
 * sending to that contact pauses until accepted (round-6 decision 1). Fresh stacks per test.
 */
import { describe, expect, it } from "vitest";

import { ensureConversation } from "@/lib/auth/start-conversation";
import type { MemorySenderKeyStore } from "@/lib/db/sender-key-store";
import { composerBlock } from "@/lib/identity/composer-block";
import { revokeDeviceWithMik } from "@/lib/identity/device-linking";
import { UNDISPLAYABLE_MESSAGE_PLACEHOLDER } from "@/lib/session/inbound/constants";
import { rotateIdentityKeyWithServices, type RotationServices } from "@/lib/identity/identity-rotation-flow";
import { memoryRecordRepo } from "@/lib/identity/record-protection";
import type { MemorySessionStore } from "@/lib/test/memory-stores";
import { createClientStack, pumpAll, type ClientStack } from "@/lib/test/server-e2e/client-stack";

const T = 180_000;

async function createSyncedGroup(creator: ClientStack, members: ClientStack[]) {
  const group = await creator.groupsApi.create({ memberUserIds: [...new Set(members.map((m) => m.userId))] });
  await creator.groupSyncService.syncGroup(group.id, group);
  for (const m of members) await m.syncService.syncGroups();
  await pumpAll([creator, ...members]);
  return group.id;
}

async function sendDirect(from: ClientStack, to: ClientStack, text: string) {
  const conv = await ensureConversation({ conversationStore: from.conversationStore, peerUserId: to.userId, peerUsername: to.username, peerDeviceId: to.deviceId });
  await from.syncService.sendOutgoing(conv.id, text);
}

/**
 * pumpAll that tolerates the app's own "priority request aborts the in-flight sync pull" rule:
 * after a list change, group-key rotations run in the background and may abort a pull — the app
 * simply pulls again, and so does this.
 */
async function pump(stacks: ClientStack[]) {
  const retry = async <T>(fn: () => Promise<T>): Promise<T> => {
    for (let i = 0; ; i++) {
      try {
        return await fn();
      } catch (e) {
        if (i >= 4 || !/aborted/i.test(String(e))) throw e;
      }
    }
  };
  for (let round = 0; round < 10; round++) {
    for (const s of stacks) {
      await s.peerDirectory.settled();
      await retry(() => s.syncService.pullPending());
    }
    let pending = 0;
    for (const s of stacks) pending += (await retry(() => s.messagesApi.getPending())).length;
    if (pending === 0) return;
  }
}

const directTexts = (s: ClientStack) => [...s.messageStore.messages.values()].filter((m) => m.direction === "incoming").map((m) => m.plaintext);
const ownKeyId = async (s: ClientStack, groupId: string) => (await s.senderKeyStore.getOwn(groupId, s.userId, s.deviceId))?.keyId ?? null;

describe("revoked device reads nothing new (server E2E)", () => {
  it(
    "after a recovery-code revoke the tablet is cut off from 1:1 and group traffic; members rotate their sender keys",
    async () => {
      const alice = await createClientStack("rralice");
      const bob = await createClientStack("rrbob");
      const tablet = await createClientStack("rrtab", { linkFrom: alice });
      const all = [alice, bob, tablet];
      const groupId = await createSyncedGroup(bob, [alice, tablet]);
      // Contacts on every device (unknown senders' 1:1 messages are not shown).
      for (const s of [alice, tablet]) {
        await ensureConversation({ conversationStore: s.conversationStore, peerUserId: bob.userId, peerUsername: bob.username, peerDeviceId: bob.deviceId });
      }

      const before1 = `before-1to1-${crypto.randomUUID()}`;
      const beforeG = `before-group-${crypto.randomUUID()}`;
      await sendDirect(bob, alice, before1);
      await bob.syncService.sendGroupOutgoing(groupId, beforeG);
      await pumpAll(all);
      expect(directTexts(tablet)).toContain(before1);
      expect(tablet.groupTexts(groupId)).toContain(beforeG);
      const bobKeyBefore = await ownKeyId(bob, groupId);
      await alice.syncService.sendGroupOutgoing(groupId, `a-${crypto.randomUUID()}`);
      await pumpAll(all);
      const aliceKey1 = await ownKeyId(alice, groupId);

      // Alice removes the tablet with her recovery code.
      await revokeDeviceWithMik(
        { accountsApi: alice.accountsApi, own: alice.identity!.own, deviceListStore: alice.stores.deviceListStore, submit: alice.accountsApi },
        tablet.deviceId,
        { entropy: alice.identity!.recoveryEntropy.slice() },
      );
      expect(await alice.verifiedDeviceIds(alice.userId)).toEqual([alice.deviceId]);

      const after1 = `after-1to1-${crypto.randomUUID()}`;
      const afterG = `after-group-${crypto.randomUUID()}`;
      expect(await bob.verifiedDeviceIds(alice.userId)).toEqual([alice.deviceId]);
      await bob.peerDirectory.settled();
      await alice.peerDirectory.settled();
      await sendDirect(bob, alice, after1);
      await bob.syncService.sendGroupOutgoing(groupId, afterG);
      await pumpAll([alice, bob]);
      expect(directTexts(alice)).toContain(after1);
      expect(alice.groupTexts(groupId)).toContain(afterG);

      // The tablet's session is dead; it gets nothing new.
      expect(await tablet.accountsApi.getDeviceLists(alice.userId, 1).then(() => 200, (e: { status?: number }) => e.status)).toBe(401);
      await tablet.syncService.pullPending().catch(() => undefined);
      expect(directTexts(tablet)).not.toContain(after1);
      expect(tablet.groupTexts(groupId)).not.toContain(afterG);

      // Bob (contact) and Alice (own device removed) both replaced their group sender keys.
      expect(bobKeyBefore).not.toBeNull();
      expect(await ownKeyId(bob, groupId)).not.toBe(bobKeyBefore);
      expect(aliceKey1).not.toBeNull();
      expect(await ownKeyId(alice, groupId)).not.toBe(aliceKey1);
      expect(bob.identityAlerts.list("contact_device_removed").some((a) => a.userId === alice.userId)).toBe(true);
    },
    T,
  );

  it(
    "identity-key rotation: published with the recovery code, contacts pause 1:1 and group sends until they accept, then both directions work",
    async () => {
      const alice = await createClientStack("rotA");
      const bob = await createClientStack("rotB");
      await ensureConversation({ conversationStore: alice.conversationStore, peerUserId: bob.userId, peerUsername: bob.username, peerDeviceId: bob.deviceId });
      const groupId = await createSyncedGroup(alice, [bob]);
      await sendDirect(bob, alice, `hi-${crypto.randomUUID()}`);
      await pump([alice, bob]);
      await sendDirect(alice, bob, `hey-${crypto.randomUUID()}`);
      await bob.syncService.sendGroupOutgoing(groupId, `g-${crypto.randomUUID()}`);
      await pump([alice, bob]);
      const aliceKeyBefore = await ownKeyId(alice, groupId);
      const oldIdentity = (await alice.stores.identityStore.getLocalIdentity())!.identityKeyPublic;

      // The app's own wiring (Devices screen → rotateIdentityKeyWithServices), on this harness phone.
      const res = await rotateIdentityKeyWithServices(
        {
          ownIdentityStore: alice.stores.ownIdentityStore,
          accountsApi: alice.accountsApi,
          cryptoKeyStore: alice.cryptoKeyStore,
          identityStore: alice.stores.identityStore,
          sessionStore: alice.sessionStore,
          deviceListStore: alice.stores.deviceListStore,
          groupSenderKeyService: alice.groupSenderKeyService,
          crypto: alice.engine,
        } as unknown as RotationServices,
        { entropy: alice.identity!.recoveryEntropy.slice() },
        { recordRepo: memoryRecordRepo(alice.stores.sessionStore as MemorySessionStore, alice.stores.senderKeyStore as MemorySenderKeyStore), otkCount: 10 },
      );
      expect(res.sessions).toBeGreaterThanOrEqual(1);
      const newIdentity = (await alice.stores.identityStore.getLocalIdentity())!.identityKeyPublic;
      expect(newIdentity).not.toEqual(oldIdentity);
      expect(await ownKeyId(alice, groupId)).not.toBe(aliceKeyBefore);

      // Bob: the list re-keyed Alice's device → alert "rotated by owner", sends paused (1:1 and group).
      const v = await bob.peerDirectory.verifiedDevices(alice.userId, { force: true });
      expect(v.blocked).toBe("identity_changed");
      expect(v.devices).toEqual([]);
      // Phase 2 round 0: the 1:1 room sees this through the trust status and greys out send.
      const blockedStatus = await bob.contactTrust.status(alice.userId);
      expect(blockedStatus).toMatchObject({ mikChanged: false, sendBlocked: "identity_changed" });
      expect(composerBlock({ peerBlocked: blockedStatus.sendBlocked })?.reason).toBe("identity_changed");
      expect(bob.identityAlerts.list("contact_identity_key_changed").some((a) => a.userId === alice.userId && /rotated by its owner/.test(a.detail))).toBe(true);
      const paused = `paused-${crypto.randomUUID()}`;
      await sendDirect(bob, alice, paused).catch(() => undefined);
      await bob.syncService.sendGroupOutgoing(groupId, `paused-g-${crypto.randomUUID()}`).catch(() => undefined);
      await pump([alice, bob]);
      expect(directTexts(alice)).not.toContain(paused);

      // Bob accepts; traffic flows both ways again (1:1 and group).
      await bob.contactTrust.acknowledge(alice.userId);
      expect((await bob.peerDirectory.verifiedDevices(alice.userId)).blocked).toBeNull();
      expect((await bob.contactTrust.status(alice.userId)).sendBlocked).toBeNull();
      const ok1 = `ok-${crypto.randomUUID()}`;
      const okG = `ok-g-${crypto.randomUUID()}`;
      const back = `back-${crypto.randomUUID()}`;
      const backG = `back-g-${crypto.randomUUID()}`;
      await sendDirect(bob, alice, ok1);
      await bob.syncService.sendGroupOutgoing(groupId, okG);
      await pump([alice, bob]);
      await sendDirect(alice, bob, back);
      await alice.syncService.sendGroupOutgoing(groupId, backG);
      await pump([alice, bob]);
      expect(directTexts(alice)).toContain(ok1);
      expect(alice.groupTexts(groupId)).toContain(okG);
      expect(directTexts(bob)).toContain(back);
      expect(bob.groupTexts(groupId)).toContain(backG);
      // Sessions were restarted under the new key: nothing Alice sent after the rotation was lost.
      expect(directTexts(bob)).not.toContain(UNDISPLAYABLE_MESSAGE_PLACEHOLDER);
    },
    T,
  );
});
