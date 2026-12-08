/**
 * Server E2E (round 3 items 3 and 6) with MIK phones on the real API:
 *  (6) the OS invalidates a phone's hardware keys (screen lock changed): challenge login and
 *      message decryption (1:1 AND group) fail with KEY_INVALIDATED — reported for the distinct
 *      "screen lock changed" warning — while other phones keep working;
 *  (3) a phone whose keys sit in software storage although it has secure hardware is flagged
 *      SOFTWARE_FALLBACK, nothing is migrated silently, and setting the phone up again (fresh
 *      hardware keys, old device revoked) clears the warning and restores 1:1 and group chat.
 * Every account / phone is fresh (isolated fixtures).
 */
import { describe, expect, it } from "vitest";

import { ensureConversation } from "@/lib/auth/start-conversation";
import { composerBlock } from "@/lib/identity/composer-block";
import { isSendBlocked } from "@/lib/identity/send-block";
import { DSK_ALIAS, HardwareKeys, IDENTITY_WRAP_ALIAS } from "@/lib/identity/hardware-keys";
import { MemorySecretStorage, SoftwareKeyBackend } from "@/lib/identity/software-keys";
import { MemoryNativeKeyBackend } from "@/lib/test/hardware-keys-stub";
import { pumpAll, type ClientStack } from "@/lib/test/server-e2e/client-stack";
import {
  loginPhone,
  newMikAccount,
  newMikPhone,
  newMikUser,
  signInMikPhone,
  withHardwareKeys,
} from "@/lib/test/server-e2e/mik-phone";
import type { HardwareWrappedCryptoKeyStore } from "@/lib/identity/identity-key-protector";

const T = 180_000;

async function befriend(...stacks: ClientStack[]) {
  for (const a of stacks)
    for (const b of stacks)
      if (a !== b && a.userId !== b.userId)
        await ensureConversation({ conversationStore: a.conversationStore, peerUserId: b.userId, peerUsername: b.username, peerDeviceId: b.deviceId });
}

async function sendDirect(from: ClientStack, to: ClientStack, text: string) {
  const conv = await ensureConversation({ conversationStore: from.conversationStore, peerUserId: to.userId, peerUsername: to.username, peerDeviceId: to.deviceId });
  await from.syncService.sendOutgoing(conv.id, text);
}

const incoming = (s: ClientStack) => [...s.messageStore.messages.values()].filter((m) => m.direction === "incoming").map((m) => m.plaintext);

async function groupOf(creator: ClientStack, members: ClientStack[]) {
  const group = await creator.groupsApi.create({ memberUserIds: [...new Set(members.map((m) => m.userId))] });
  await creator.groupSyncService.syncGroup(group.id, group);
  for (const m of members) await m.syncService.syncGroups();
  await pumpAll([creator, ...members]);
  return group.id;
}

describe("hardware-key warnings (server E2E)", () => {
  it(
    "(6) keys invalidated by a screen-lock change: login and 1:1 + group decryption fail with KEY_INVALIDATED; others are fine",
    async () => {
      const alice = await newMikUser("invalice");
      const bob = await newMikUser("invbob");
      const carol = await newMikUser("invcarol");
      await befriend(alice.stack, bob.stack, carol.stack);
      const all = [alice.stack, bob.stack, carol.stack];
      const groupId = await groupOf(bob.stack, [alice.stack, carol.stack]);
      const pre = `pre ${crypto.randomUUID()}`;
      await bob.stack.syncService.sendGroupOutgoing(groupId, pre);
      await sendDirect(bob.stack, alice.stack, `pre1 ${crypto.randomUUID()}`);
      await pumpAll(all);
      expect(alice.stack.groupTexts(groupId)).toContain(pre);

      // The user changes the screen lock: the OS invalidates both hardware keys of alice's phone.
      alice.phone.native.invalidate(DSK_ALIAS);
      alice.phone.native.invalidate(IDENTITY_WRAP_ALIAS);
      (alice.stack.cryptoKeyStore as HardwareWrappedCryptoKeyStore).forgetCachedIdentityKey(); // app locked / restarted

      await expect(loginPhone(alice.phone)).rejects.toMatchObject({ code: "KEY_INVALIDATED" });
      const d = `after 1:1 ${crypto.randomUUID()}`;
      await sendDirect(bob.stack, alice.stack, d);
      const g = `after group ${crypto.randomUUID()}`;
      await bob.stack.syncService.sendGroupOutgoing(groupId, g);
      await pumpAll(all, 3);
      expect(incoming(alice.stack)).not.toContain(d);
      expect(alice.stack.groupTexts(groupId)).not.toContain(g);

      const failures = alice.phone.hardwareKeys.recentFailures();
      expect(failures.map((f) => f.code)).toContain("KEY_INVALIDATED");
      expect(failures.some((f) => f.code === "KEY_INVALIDATED" && f.operation === "sign" && f.alias === DSK_ALIAS)).toBe(true);
      expect(failures.some((f) => f.code === "KEY_INVALIDATED" && f.operation === "unwrap" && f.alias === IDENTITY_WRAP_ALIAS)).toBe(true);
      expect(failures.some((f) => f.code === "HARDWARE_FAILED")).toBe(false);

      // Carol (another phone) still gets both 1:1 and group, and her hardware reports nothing.
      const dc = `to carol ${crypto.randomUUID()}`;
      await sendDirect(bob.stack, carol.stack, dc);
      await pumpAll([bob.stack, carol.stack]);
      expect(incoming(carol.stack)).toContain(dc);
      expect(carol.stack.groupTexts(groupId)).toContain(g);
      expect(carol.phone.hardwareKeys.recentFailures()).toHaveLength(0);
      expect((await loginPhone(carol.phone)).deviceId).toBe(carol.phone.deviceId);
    },
    T,
  );

  it(
    "(3) software-stored keys on a phone with hardware are flagged, never migrated silently; setting up again fixes it",
    async () => {
      // An "old build" set the phone up while hardware was unavailable: keys in software storage.
      const storage = new MemorySecretStorage();
      const oldBuild = new HardwareKeys({ native: null, software: new SoftwareKeyBackend(storage) });
      const acct = newMikAccount();
      const soft = await newMikPhone({ hardwareKeys: oldBuild });
      expect(soft.hwLevel).toBe("SOFTWARE");
      await acct.create(soft);

      // App update: the phone has secure hardware now.
      const native = new MemoryNativeKeyBackend("STRONGBOX");
      const updated = withHardwareKeys(soft, new HardwareKeys({ native, software: new SoftwareKeyBackend(storage) }));
      const softStack = await signInMikPhone("softphone", acct, updated);
      const bob = await newMikUser("softbob");
      await befriend(softStack, bob.stack);

      const seen: string[] = [];
      updated.hardwareKeys.onHardwareFailure((f) => seen.push(f.code));
      expect(await updated.hardwareKeys.auditSoftwareFallback()).toEqual([DSK_ALIAS, IDENTITY_WRAP_ALIAS]);
      expect(seen).toEqual(["SOFTWARE_FALLBACK"]);

      // Still usable (so the warning can be read), but nothing moved to hardware behind the user's back.
      const t = `still readable ${crypto.randomUUID()}`;
      await sendDirect(bob.stack, softStack, t);
      await pumpAll([bob.stack, softStack]);
      expect(incoming(softStack)).toContain(t);
      expect(native.aliases).toEqual([]);

      // Step 11: sending is blocked on this phone — 1:1, group and reactions — until it is set up again.
      // Phase 2 round 0: the same hardware facade the rooms read greys out the composer (1:1 and group).
      expect(composerBlock({ softwareFallback: isSendBlocked(updated.hardwareKeys) })?.reason).toBe("software_fallback");
      const blockedGroup = await groupOf(bob.stack, [softStack]);
      const blocked1 = `blocked ${crypto.randomUUID()}`;
      const conv = await softStack.conversationStore.getByPeer(bob.stack.userId);
      await expect(softStack.syncService.sendOutgoing(conv!.id, blocked1)).rejects.toMatchObject({ name: "SendBlockedError", code: "SOFTWARE_FALLBACK" });
      await expect(softStack.syncService.sendGroupOutgoing(blockedGroup, blocked1)).rejects.toMatchObject({ name: "SendBlockedError" });
      await expect(
        softStack.syncService.sendReaction({ conversationId: conv!.id, targetServerEnvelopeId: crypto.randomUUID(), emoji: "👍", op: "add" }),
      ).rejects.toMatchObject({ name: "SendBlockedError" });
      await pumpAll([bob.stack, softStack]);
      expect(incoming(bob.stack)).not.toContain(blocked1);
      expect(bob.stack.groupTexts(blockedGroup)).not.toContain(blocked1);
      const blob = (await soft.stores.cryptoKeyStore.getIdentityPrivateKey())!;
      expect(HardwareKeys.blobBackend(blob.slice(4))).toBe("software");

      // "Set this phone up again": fresh hardware keys (MIK-certified), the software device revoked.
      const fresh = await newMikPhone();
      expect(fresh.hwLevel).toBe("STRONGBOX");
      await acct.addActive(fresh);
      await acct.revoke(soft);
      await expect(loginPhone(updated)).rejects.toMatchObject({ status: 401 });
      const freshStack = await signInMikPhone("freshphone", acct, fresh);
      expect(await fresh.hardwareKeys.auditSoftwareFallback()).toEqual([]);
      expect(fresh.hardwareKeys.recentFailures()).toHaveLength(0);
      await befriend(freshStack, bob.stack);
      const groupId = await groupOf(bob.stack, [freshStack]);
      const d = `fresh 1:1 ${crypto.randomUUID()}`;
      await sendDirect(bob.stack, freshStack, d);
      const g = `fresh group ${crypto.randomUUID()}`;
      await bob.stack.syncService.sendGroupOutgoing(groupId, g);
      await pumpAll([bob.stack, freshStack]);
      expect(incoming(freshStack)).toContain(d);
      expect(freshStack.groupTexts(groupId)).toContain(g);
      const back = `fresh back ${crypto.randomUUID()}`;
      await freshStack.syncService.sendGroupOutgoing(groupId, back);
      await pumpAll([bob.stack, freshStack]);
      expect(bob.stack.groupTexts(groupId)).toContain(back);
      // Bob no longer sees the software device at all.
      expect(await bob.stack.verifiedDeviceIds(acct.accountId)).toEqual([fresh.deviceId]);
    },
    T,
  );
});
