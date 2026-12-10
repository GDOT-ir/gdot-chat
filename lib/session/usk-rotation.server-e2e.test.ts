/**
 * Phase 2 round 8 end to end over the real server: removing a device with the recovery code also
 * replaces the account's USK. The server accepts the rotated list (its validator requires the new
 * USK to be MIK-certified and every name re-sealed); the remaining own devices converge on the new
 * USK — pushed right away, or asked for when a device was offline — and read the names again; the
 * removed device's old USK opens nothing; contacts we verified stay verified; the contact sees one
 * removal; 1:1 and group traffic keeps working. Fresh stacks (accounts, keys, groups) per test.
 */
import { describe, expect, it } from "vitest";

import { ensureConversation } from "@/lib/auth/start-conversation";
import { revealUskSeed } from "@/lib/identity/account-setup";
import { fetchVerifiedChain } from "@/lib/test/identity-fixtures";
import { bytesToBase64 } from "@/lib/crypto/encoding";
import { mikRemoveDevices, openDeviceName } from "@/lib/identity/device-list";
import { withMik } from "@/lib/identity/mik";
import { certifyUsk, generateUsk } from "@/lib/identity/usk";
import { createClientStack, type ClientStack } from "@/lib/test/server-e2e/client-stack";

const T = 240_000;

async function pump(stacks: ClientStack[]) {
  const retry = async <R>(fn: () => Promise<R>): Promise<R> => {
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

async function sendDirect(from: ClientStack, to: ClientStack, text: string) {
  const conv = await ensureConversation({ conversationStore: from.conversationStore, peerUserId: to.userId, peerUsername: to.username, peerDeviceId: to.deviceId });
  await from.syncService.sendOutgoing(conv.id, text);
}

const incoming = (s: ClientStack) => [...s.messageStore.messages.values()].filter((m) => m.direction === "incoming").map((m) => m.plaintext);
const ownUsk = async (s: ClientStack) => (await s.stores.ownIdentityStore.get())!.uskPublic;
const seedOf = async (s: ClientStack) => revealUskSeed(s.signingKeys!, (await s.stores.ownIdentityStore.get())!);

/** Alice with phone + laptop + tablet (all holding the USK), Bob as a verified contact, one group of all. */
async function world(tag: string) {
  const alice = await createClientStack(`${tag}a`);
  const bob = await createClientStack(`${tag}b`);
  const laptop = await createClientStack(`${tag}l`, { linkFrom: alice });
  const tablet = await createClientStack(`${tag}t`, { linkFrom: alice });
  const all = [alice, bob, laptop, tablet];
  for (const s of [alice, laptop, tablet]) {
    await ensureConversation({ conversationStore: s.conversationStore, peerUserId: bob.userId, peerUsername: bob.username, peerDeviceId: bob.deviceId });
  }
  await ensureConversation({ conversationStore: bob.conversationStore, peerUserId: alice.userId, peerUsername: alice.username, peerDeviceId: alice.deviceId });
  const group = await bob.groupsApi.create({ memberUserIds: [alice.userId] });
  await bob.groupSyncService.syncGroup(group.id, group);
  for (const s of [alice, laptop, tablet]) await s.syncService.syncGroups();
  await pump(all);
  // Alice verifies Bob (USK cross-signature, synced to her other devices).
  await alice.contactTrust.markVerified(bob.userId);
  await pump(all);
  for (const s of [alice, laptop, tablet]) {
    await s.deviceLinkService.refresh();
    expect(s.deviceLinkService.store.getState().hasUsk).toBe(true);
    expect((await s.contactTrust.status(bob.userId)).verified).toBe(true);
  }
  return { alice, bob, laptop, tablet, all, groupId: group.id };
}

async function expectTrafficFlows(w: Awaited<ReturnType<typeof world>>, devices: ClientStack[]) {
  const d1 = `d-${crypto.randomUUID()}`;
  const g1 = `g-${crypto.randomUUID()}`;
  await sendDirect(w.bob, w.alice, d1);
  await w.bob.syncService.sendGroupOutgoing(w.groupId, g1);
  await pump([w.alice, w.bob, w.laptop]);
  for (const s of devices) {
    expect(incoming(s)).toContain(d1);
    expect(s.groupTexts(w.groupId)).toContain(g1);
  }
  const back = `back-${crypto.randomUUID()}`;
  const backG = `back-g-${crypto.randomUUID()}`;
  await sendDirect(w.laptop, w.bob, back);
  await w.laptop.syncService.sendGroupOutgoing(w.groupId, backG);
  await pump([w.alice, w.bob, w.laptop]);
  expect(incoming(w.bob)).toContain(back);
  expect(w.bob.groupTexts(w.groupId)).toContain(backG);
  return { d1, g1 };
}

describe("USK replaced on recovery-code removal (server E2E)", () => {
  it(
    "phone removes the tablet: new USK on the server, laptop gets it at once, names readable, Bob stays verified, traffic flows",
    async () => {
      const w = await world("ur");
      const { alice, bob, laptop, tablet } = w;
      const oldPub = await ownUsk(alice);
      const tabletOldSeed = await seedOf(tablet);
      const removedBefore = bob.identityAlerts.list("contact_device_removed").filter((a) => a.userId === alice.userId).length;

      await alice.removeOwnDeviceWithRecovery(tablet.deviceId);
      const chain = await fetchVerifiedChain(alice.accountsApi, alice.userId, alice.identity!.own.mikPublic);
      const list = chain.at(-1)!.list;
      expect(list.uskPublic).not.toEqual(oldPub);
      expect(list.devices.map((d) => d.deviceId).sort()).toEqual([alice.deviceId, laptop.deviceId].sort());
      expect(await ownUsk(alice)).toEqual(list.uskPublic);

      // The push reaches the laptop over its Signal session.
      await pump([alice, bob, laptop]);
      expect(await ownUsk(laptop)).toEqual(list.uskPublic);
      for (const s of [alice, laptop]) {
        await s.deviceLinkService.refresh();
        const st = s.deviceLinkService.store.getState();
        expect(st).toMatchObject({ hasUsk: true, uskStale: false });
        expect(st.devices.map((d) => d.deviceId).sort()).toEqual([alice.deviceId, laptop.deviceId].sort());
        expect(st.devices.every((d) => d.name !== null)).toBe(true);
        // Verified contacts stay verified: cross-signatures were re-signed with the new USK.
        expect((await s.contactTrust.status(bob.userId)).verified).toBe(true);
      }
      // The removed tablet: logged out, and its old USK opens none of the new names.
      expect(await tablet.accountsApi.getDeviceLists(alice.userId, 1).then(() => 200, (e: { status?: number }) => e.status)).toBe(401);
      for (const d of list.devices) expect(openDeviceName(tabletOldSeed, d.deviceId, d.encName)).toBeNull();

      // Bob sees exactly one removal; 1:1 and group keep working; the tablet gets nothing new.
      await bob.peerDirectory.verifiedDevices(alice.userId, { force: true });
      await bob.peerDirectory.settled();
      expect(bob.identityAlerts.list("contact_device_removed").filter((a) => a.userId === alice.userId).length).toBe(removedBefore + 1);
      const { d1, g1 } = await expectTrafficFlows(w, [alice, laptop]);
      await tablet.syncService.pullPending().catch(() => undefined);
      expect(incoming(tablet)).not.toContain(d1);
      expect(tablet.groupTexts(w.groupId)).not.toContain(g1);
    },
    T,
  );

  it(
    "laptop offline during the removal: names hidden (stale) until it asks and gets the new USK; then it is current and verified",
    async () => {
      const w = await world("uo");
      const { alice, bob, laptop, tablet } = w;
      // The laptop removes the tablet this time — group / role parity: any active own device can.
      await laptop.removeOwnDeviceWithRecovery(tablet.deviceId);
      const list = (await fetchVerifiedChain(laptop.accountsApi, laptop.userId, laptop.identity!.own.mikPublic)).at(-1)!.list;
      expect(await ownUsk(laptop)).toEqual(list.uskPublic);

      // The phone was offline: before pulling anything, it sees its USK is stale.
      await alice.deviceLinkService.refresh();
      expect(alice.deviceLinkService.store.getState()).toMatchObject({ hasUsk: false, uskStale: true });
      expect(alice.deviceLinkService.store.getState().devices.every((d) => d.name === null)).toBe(true);
      expect(await ownUsk(alice)).not.toEqual(list.uskPublic);

      // Back online: the push and/or its own request (sent by refresh) get it the new USK.
      await pump([alice, bob, laptop]);
      expect(await ownUsk(alice)).toEqual(list.uskPublic);
      await alice.deviceLinkService.refresh();
      expect(alice.deviceLinkService.store.getState()).toMatchObject({ hasUsk: true, uskStale: false });
      expect(alice.deviceLinkService.store.getState().devices.every((d) => d.name !== null)).toBe(true);
      expect((await alice.contactTrust.status(bob.userId)).verified).toBe(true);
      expect((await laptop.contactTrust.status(bob.userId)).verified).toBe(true);
      await expectTrafficFlows(w, [alice, laptop]);
    },
    T,
  );

  it(
    "the server refuses a USK change that keeps names sealed under the old USK, or whose certificate is not by the account's MIK",
    async () => {
      const alice = await createClientStack("urv");
      const laptop = await createClientStack("urvl", { linkFrom: alice });
      const mikPublic = alice.identity!.own.mikPublic;
      const prev = (await fetchVerifiedChain(alice.accountsApi, alice.userId, mikPublic)).at(-1)!;
      const submit = (wire: Uint8Array) => alice.accountsApi.submitDeviceList(alice.userId, { signedDeviceListBase64: bytesToBase64(wire) });
      const newUsk = generateUsk();
      const notResealed = await withMik(alice.identity!.recoveryEntropy.slice(), "", (mik) =>
        mikRemoveDevices({
          mik,
          prev,
          deviceIds: [laptop.deviceId],
          issuedAt: Date.now(),
          account: { accountId: prev.list.accountId, mikPublic: prev.list.mikPublic, uskPublic: newUsk.publicKey, uskCertSig: certifyUsk(mik, prev.list.accountId, newUsk.publicKey) },
        }),
      );
      await expect(submit(notResealed.wire)).rejects.toMatchObject({ status: 400, message: expect.stringMatching(/USK_ROTATION_NAMES_NOT_RESEALED|old USK/) });
      const otherMik = await withMik(crypto.getRandomValues(new Uint8Array(32)), "", (other) =>
        withMik(alice.identity!.recoveryEntropy.slice(), "", (mik) =>
          mikRemoveDevices({
            mik,
            prev,
            deviceIds: [laptop.deviceId],
            issuedAt: Date.now(),
            rotateUsk: { newUsk, oldSeed: null },
            account: { accountId: prev.list.accountId, mikPublic: prev.list.mikPublic, uskPublic: newUsk.publicKey, uskCertSig: certifyUsk(other, prev.list.accountId, newUsk.publicKey) },
          }),
        ),
      );
      await expect(submit(otherMik.wire)).rejects.toMatchObject({ status: 400, message: expect.stringMatching(/BAD_CERT|cert/i) });
      // Nothing changed: still the same list and USK, the laptop still listed.
      const after = (await fetchVerifiedChain(alice.accountsApi, alice.userId, mikPublic)).at(-1)!.list;
      expect(after.version).toBe(prev.list.version);
      expect(after.uskPublic).toEqual(prev.list.uskPublic);
      expect(after.devices.some((d) => d.deviceId === laptop.deviceId)).toBe(true);
    },
    T,
  );
});
