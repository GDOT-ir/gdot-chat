/**
 * Step 9 against the real API + Postgres (server E2E): contacts' signed device lists are the
 * only source of who gets ciphertext, in 1:1 AND groups.
 *   - device add / remove alerts, persisted across an app restart;
 *   - per-contact strict mode withholds a new device until acknowledged (1:1 + group);
 *   - MIK-based verification (USK cross-signature) survives a contact's device add and syncs to
 *     our own newly active device; unverify syncs too;
 *   - a contact whose master identity changes is blocked (1:1 + group) until accepted;
 *   - with KT pinned, adopted lists are proven in the log.
 * Every test creates its own accounts and phones. The MIK change cannot happen on a real server
 * (it refuses a list not signed by the stored MIK), so that test feeds the viewer's directory a
 * forged chain through its accounts API — exactly what a malicious server would do.
 */
import { describe, expect, inject, it } from "vitest";

import { ensureConversation } from "@/lib/auth/start-conversation";
import { base64ToBytes } from "@/lib/crypto/encoding";
import { fakeAccount, toDto } from "@/lib/test/chain-fixtures";
import { createClientStack, pumpAll, type ClientStack } from "@/lib/test/server-e2e/client-stack";
import { newMikPhone, newMikUser, signInMikPhone } from "@/lib/test/server-e2e/mik-phone";
import type { AuthResult } from "@/lib/api/api-types";
import type { MemoryAuthStore } from "@/lib/session/memory-auth-store";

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

const incomingTexts = (s: ClientStack) =>
  [...s.messageStore.messages.values()].filter((m) => m.direction === "incoming").map((m) => m.plaintext);

async function groupOf(creator: ClientStack, members: ClientStack[], extra: ClientStack[] = []) {
  const group = await creator.groupsApi.create({ memberUserIds: [...new Set(members.map((m) => m.userId))] });
  await creator.groupSyncService.syncGroup(group.id, group);
  for (const m of [...members, ...extra]) await m.syncService.syncGroups();
  await pumpAll([creator, ...members, ...extra]);
  return group.id;
}

async function sessionOf(store: MemoryAuthStore): Promise<AuthResult> {
  return {
    accessToken: (await store.getAccessToken())!,
    refreshToken: (await store.getRefreshToken())!,
    accessTokenExpiresAt: (await store.getAccessTokenExpiresAt())!,
    userId: (await store.getUserId())!,
    deviceId: (await store.getDeviceId())!,
  };
}

const unseenKinds = (s: ClientStack, userId: string) => s.identityAlerts.unseenFor(userId).map((a) => a.kind).sort();

describe("contact device lists + trust (server E2E, step 9)", () => {
  it(
    "device add / remove raise alerts, change who gets 1:1 messages, and the alerts survive a restart",
    async () => {
      const alice = await newMikUser("alice");
      const bob = await newMikUser("bob");
      await befriend(alice.stack, bob.stack);
      const t0 = `hello ${crypto.randomUUID()}`;
      await sendDirect(alice.stack, bob.stack, t0);
      await pumpAll([alice.stack, bob.stack]);
      expect(incomingTexts(bob.stack)).toContain(t0);
      expect(alice.stack.identityAlerts.unseenFor(bob.stack.userId)).toHaveLength(0); // first sight = pin, no alert

      const phone2 = await newMikPhone();
      await bob.acct.addActive(phone2);
      const bob2 = await signInMikPhone("bob2", bob.acct, phone2);
      await befriend(bob2, alice.stack);
      expect(await alice.stack.verifiedDeviceIds(bob.stack.userId)).toEqual([bob.phone.deviceId, phone2.deviceId].sort());
      const added = alice.stack.identityAlerts.unseenFor(bob.stack.userId);
      expect(added.map((a) => a.kind)).toEqual(["contact_device_added"]);
      expect(added[0]!.severity).toBe("critical"); // a one-device contact suddenly has two

      const t1 = `both ${crypto.randomUUID()}`;
      await sendDirect(alice.stack, bob.stack, t1);
      await pumpAll([alice.stack, bob.stack, bob2]);
      expect(incomingTexts(bob.stack)).toContain(t1);
      expect(incomingTexts(bob2)).toContain(t1);

      await bob.acct.revoke(phone2);
      expect(await alice.stack.verifiedDeviceIds(bob.stack.userId)).toEqual([bob.phone.deviceId]);
      expect(unseenKinds(alice.stack, bob.stack.userId)).toEqual(["contact_device_added", "contact_device_removed"]);
      const t2 = `after revoke ${crypto.randomUUID()}`;
      await sendDirect(alice.stack, bob.stack, t2);
      await pumpAll([alice.stack, bob.stack]);
      expect(incomingTexts(bob.stack)).toContain(t2);
      expect((await bob2.messagesApi.getPending().catch(() => [])).length).toBe(0);
      expect(incomingTexts(bob2)).not.toContain(t2);

      // App restart on the same phone: alerts and the pinned trust come back from storage.
      const restarted = await createClientStack("alice-again", {
        existing: { stores: alice.phone.stores, authStore: alice.stack.authStore, auth: await sessionOf(alice.stack.authStore), username: alice.stack.username },
        hardwareKeys: alice.phone.hardwareKeys,
      });
      await restarted.identityAlerts.hydrate();
      expect(unseenKinds(restarted, bob.stack.userId)).toEqual(["contact_device_added", "contact_device_removed"]);
      const st = await restarted.contactTrust.status(bob.stack.userId);
      expect(st).toMatchObject({ deviceCount: 1, mikChanged: false, verified: false, strict: false });
      expect(st.unseenAlerts).toHaveLength(2);
      await restarted.contactTrust.acknowledge(bob.stack.userId);
      expect(restarted.identityAlerts.unseenFor(bob.stack.userId)).toHaveLength(0);
    },
    T,
  );

  it(
    "strict mode: a contact's new device gets nothing (1:1 + group) until acknowledged",
    async () => {
      const alice = await createClientStack("alice");
      const bob = await newMikUser("bob");
      await befriend(alice, bob.stack);
      const groupId = await groupOf(alice, [bob.stack]);
      await alice.contactTrust.setStrict(bob.stack.userId, true);
      expect((await alice.contactTrust.status(bob.stack.userId)).strict).toBe(true);

      const phone2 = await newMikPhone();
      await bob.acct.addActive(phone2);
      const bob2 = await signInMikPhone("bob2", bob.acct, phone2);
      await befriend(bob2, alice);
      await bob2.syncService.syncGroups();
      // Visible as withheld; alerts still raised (they are always on).
      expect(await alice.verifiedDeviceIds(bob.stack.userId)).toEqual([bob.phone.deviceId]);
      expect((await alice.contactTrust.status(bob.stack.userId)).withheldCount).toBe(1);
      expect(unseenKinds(alice, bob.stack.userId)).toEqual(["contact_device_added"]);

      const t1 = `strict 1:1 ${crypto.randomUUID()}`;
      const g1 = `strict group ${crypto.randomUUID()}`;
      await sendDirect(alice, bob.stack, t1);
      await alice.syncService.sendGroupOutgoing(groupId, g1);
      await pumpAll([alice, bob.stack, bob2]);
      expect(incomingTexts(bob.stack)).toContain(t1);
      expect(bob.stack.groupTexts(groupId)).toContain(g1);
      expect(incomingTexts(bob2)).not.toContain(t1);
      expect(bob2.groupTexts(groupId)).not.toContain(g1);

      await alice.contactTrust.acknowledge(bob.stack.userId);
      expect(await alice.verifiedDeviceIds(bob.stack.userId)).toEqual([bob.phone.deviceId, phone2.deviceId].sort());
      expect(alice.identityAlerts.unseenFor(bob.stack.userId)).toHaveLength(0);
      const t2 = `acked 1:1 ${crypto.randomUUID()}`;
      const g2 = `acked group ${crypto.randomUUID()}`;
      await sendDirect(alice, bob.stack, t2);
      await alice.syncService.sendGroupOutgoing(groupId, g2);
      await pumpAll([alice, bob.stack, bob2]);
      expect(incomingTexts(bob2)).toContain(t2);
      expect(bob2.groupTexts(groupId)).toContain(g2);
      expect(incomingTexts(bob2)).not.toContain(t1);
    },
    T,
  );

  it(
    "verification is MIK-based: survives the contact adding a device and syncs to our own new device",
    async () => {
      const alice = await createClientStack("alice");
      const carol = await createClientStack("carol");
      await befriend(alice, carol);
      const before = await alice.contactTrust.status(carol.userId);
      expect(before.verified).toBe(false);
      // Both sides compute the same 60-digit number.
      expect((await carol.contactTrust.status(alice.userId)).safetyNumber).toBe(before.safetyNumber);

      await alice.contactTrust.markVerified(carol.userId);
      expect((await alice.contactTrust.status(carol.userId)).verified).toBe(true);

      // Our second device (instant add with the recovery code) gets the USK, then the cross-signatures.
      const alicePhone = await createClientStack("alicephone", { qrLinkFrom: { from: alice, mode: "mik" } });
      await alicePhone.deviceLinkService.refresh(); // ACTIVE at once → asks our other devices for cross-signatures
      await pumpAll([alice, alicePhone, carol]);
      await alice.peerDirectory.settled();
      await pumpAll([alice, alicePhone, carol]);
      expect((await alicePhone.stores.ownIdentityStore.get())!.uskPrivateWrapped.length).toBeGreaterThan(0);
      expect((await alicePhone.contactTrust.status(carol.userId)).verified).toBe(true);

      // Carol adds a device: alert, but still verified (her identity did not change).
      const carolPhone = await createClientStack("carolphone", { qrLinkFrom: { from: carol, mode: "mik" } });
      expect(await alice.verifiedDeviceIds(carol.userId)).toEqual([carol.deviceId, carolPhone.deviceId].sort());
      const st = await alice.contactTrust.status(carol.userId);
      expect(st).toMatchObject({ verified: true, mikChanged: false, deviceCount: 2 });
      expect(unseenKinds(alice, carol.userId)).toEqual(["contact_device_added"]);
      expect(st.safetyNumber).toBe(before.safetyNumber);

      await alice.contactTrust.unverify(carol.userId);
      await pumpAll([alice, alicePhone, carol, carolPhone]);
      expect((await alice.contactTrust.status(carol.userId)).verified).toBe(false);
      expect((await alicePhone.contactTrust.status(carol.userId)).verified).toBe(false);
    },
    T,
  );

  it(
    "a contact whose master identity changed is blocked in 1:1 and group until the change is accepted",
    async () => {
      const alice = await createClientStack("alice");
      const bob = await createClientStack("bob");
      const carol = await createClientStack("carol");
      await befriend(alice, bob, carol);
      const t0 = `before ${crypto.randomUUID()}`;
      await sendDirect(alice, bob, t0);
      await pumpAll([alice, bob]);
      expect(incomingTexts(bob)).toContain(t0);

      const pinnedNumber = (await alice.contactTrust.status(bob.userId)).safetyNumber;
      // A malicious server now serves Alice a longer chain for Bob, signed by another master key.
      const impostor = await fakeAccount(3, { userId: bob.userId });
      const real = alice.accountsApi.getDeviceLists.bind(alice.accountsApi);
      alice.accountsApi.getDeviceLists = async (userId: string, fromVersion = 1) =>
        userId === bob.userId ? impostor.chain.filter((s) => s.list.version >= fromVersion).map(toDto) : real(userId, fromVersion);

      await alice.peerDirectory.state(bob.userId, { force: true });
      const st = await alice.contactTrust.status(bob.userId);
      expect(st.mikChanged).toBe(true);
      // While changed, the screen shows the NEW identity's number, so it can be compared before accepting.
      expect(st.safetyNumber).not.toBe(pinnedNumber);
      expect(unseenKinds(alice, bob.userId)).toEqual(["contact_mik_changed"]);
      expect(await alice.verifiedDeviceIds(bob.userId)).toEqual([]);
      // None of the impostor's devices are ever used.
      const t1 = `blocked ${crypto.randomUUID()}`;
      await expect(sendDirect(alice, bob, t1)).rejects.toThrow();
      await pumpAll([alice, bob]);
      expect(incomingTexts(bob)).not.toContain(t1);

      const groupId = await groupOf(alice, [bob, carol]);
      const g1 = `group ${crypto.randomUUID()}`;
      await alice.syncService.sendGroupOutgoing(groupId, g1);
      await pumpAll([alice, bob, carol]);
      expect(carol.groupTexts(groupId)).toContain(g1);
      expect(bob.groupTexts(groupId)).not.toContain(g1);

      // Accepting re-pins to the new identity: no longer blocked, not verified, alert cleared.
      await alice.contactTrust.acceptMikChange(bob.userId);
      const after = await alice.contactTrust.status(bob.userId);
      expect(after).toMatchObject({ mikChanged: false, verified: false, deviceCount: 3 });
      expect(after.safetyNumber).toBe(st.safetyNumber);
      expect(alice.identityAlerts.unseenFor(bob.userId)).toHaveLength(0);
      expect(await alice.verifiedDeviceIds(bob.userId)).toEqual(impostor.devices.map((d) => d.deviceId).sort());
    },
    T,
  );

  it(
    "with KT pinned, a contact's lists are adopted only after their inclusion proofs check out",
    async () => {
      const viewer = await createClientStack("ktview", { ktPublicKey: base64ToBytes(inject("ktPublicKeyBase64")) });
      expect(viewer.ktVerifier.enabled).toBe(true);
      const bob = await newMikUser("bob");
      await befriend(viewer, bob.stack);
      expect(await viewer.verifiedDeviceIds(bob.stack.userId)).toEqual([bob.phone.deviceId]);
      const phone2 = await newMikPhone();
      await bob.acct.addActive(phone2);
      expect(await viewer.verifiedDeviceIds(bob.stack.userId)).toEqual([bob.phone.deviceId, phone2.deviceId].sort());
      expect(viewer.identityAlerts.list("kt_inclusion_failed")).toHaveLength(0);
      const t = `kt ${crypto.randomUUID()}`;
      await sendDirect(viewer, bob.stack, t);
      await pumpAll([viewer, bob.stack]);
      expect(incomingTexts(bob.stack)).toContain(t);
    },
    T,
  );
});
