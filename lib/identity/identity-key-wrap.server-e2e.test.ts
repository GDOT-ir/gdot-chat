/**
 * Server E2E (Phase 1 step 2): phones whose Signal identity private key is hardware-wrapped
 * (simulated native backend per phone) register, exchange 1:1 and group messages through the
 * real API, survive an app lock (plaintext key dropped from memory), and a phone whose
 * hardware key is gone can no longer use its identity — nor its stored Signal sessions and
 * sender keys (decision 2026-12-06 (2): records sealed with the hardware-bound key), so a copied
 * DB cannot decrypt old chats or groups. Every stack is a fresh user.
 */
import { describe, expect, it } from "vitest";

import { HardwareKeys, IDENTITY_WRAP_ALIAS } from "@/lib/identity/hardware-keys";
import { HardwareWrappedCryptoKeyStore, IdentityKeyUnavailableError } from "@/lib/identity/identity-key-protector";
import { MemorySecretStorage, SoftwareKeyBackend } from "@/lib/identity/software-keys";
import { sessionStoreKey } from "@/lib/crypto/signal-address";
import { RecordCipher } from "@/lib/identity/record-protection";
import { ensureConversation } from "@/lib/auth/start-conversation";
import { createClientStack, pumpAll, type ClientStack } from "@/lib/test/server-e2e/client-stack";
import { MemoryNativeKeyBackend } from "@/lib/test/hardware-keys-stub";

const T = 120_000;

/** 1:1 send exactly like the app (conversation + SyncService.sendOutgoing). */
async function sendDirect(from: ClientStack, to: ClientStack, text: string) {
  const conv = await ensureConversation({
    conversationStore: from.conversationStore,
    peerUserId: to.userId,
    peerUsername: to.username,
    peerDeviceId: to.deviceId,
  });
  await from.syncService.sendOutgoing(conv.id, text);
}

/** Both phones have each other as contacts (otherwise 1:1 lands in message requests). */
async function befriend(...stacks: ClientStack[]) {
  for (const a of stacks)
    for (const b of stacks)
      if (a !== b)
        await ensureConversation({
          conversationStore: a.conversationStore,
          peerUserId: b.userId,
          peerUsername: b.username,
          peerDeviceId: b.deviceId,
        });
}

function incoming(s: ClientStack): string[] {
  return [...s.messageStore.messages.values()].filter((m) => m.direction === "incoming").map((m) => m.plaintext);
}

async function createSyncedGroup(creator: ClientStack, members: ClientStack[], tolerant = false) {
  const group = await creator.groupsApi.create({ memberUserIds: members.map((m) => m.userId) });
  await creator.groupSyncService.syncGroup(group.id, group);
  for (const m of members) {
    const syncing = m.syncService.syncGroups();
    await (tolerant ? syncing.catch(() => undefined) : syncing);
  }
  const pumping = pumpAll([creator, ...members]);
  await (tolerant ? pumping.catch(() => undefined) : pumping);
  return group.id;
}

async function expectWrapped(s: ClientStack) {
  expect(s.cryptoKeyStore).toBeInstanceOf(HardwareWrappedCryptoKeyStore);
  const stored = (await s.stores.cryptoKeyStore.getIdentityPrivateKey())!;
  const plain = (await s.cryptoKeyStore.getIdentityPrivateKey())!;
  expect(plain).toHaveLength(32);
  expect(stored.length).toBeGreaterThan(40);
  expect(Buffer.from(stored).includes(Buffer.from(plain))).toBe(false);
}

/** Every stored session blob and sender-key secret of the phone is sealed (nothing usable at rest). */
async function expectRecordsSealed(s: ClientStack, groupId: string, peers: ClientStack[]) {
  const rawSessions = await s.stores.sessionStore.listAllRaw();
  let sessions = 0;
  for (const rec of rawSessions) {
    sessions++;
    expect(RecordCipher.isSealed(rec.serialized)).toBe(true);
    expect((await s.sessionStore.get(rec.peerDeviceId))!.serialized[0]).not.toBe(0x47);
  }
  expect(sessions).toBeGreaterThan(0);
  const distId = await s.stores.libSignalSenderKeyStore.getGroupDistributionId(groupId);
  const sendersToCheck = [s, ...peers];
  let sealedSenderKeys = 0;
  for (const sender of sendersToCheck) {
    const senderDistId = await sender.stores.libSignalSenderKeyStore.getGroupDistributionId(groupId);
    if (!senderDistId) continue;
    const rawRec = await s.stores.libSignalSenderKeyStore.loadSenderKey({ name: sender.deviceId, deviceId: 1 }, senderDistId);
    if (!rawRec) continue;
    sealedSenderKeys++;
    expect(RecordCipher.isSealed(rawRec)).toBe(true);
    const openedRec = await s.engine.stores.senderKey.loadSenderKey({ name: sender.deviceId, deviceId: 1 }, senderDistId);
    expect(openedRec).not.toBeNull();
    expect(RecordCipher.isSealed(openedRec!)).toBe(false);
  }
  expect(distId !== null || sealedSenderKeys > 0).toBe(true);
  expect(sealedSenderKeys).toBeGreaterThan(0);
}

describe("hardware-wrapped identity keys (server E2E)", () => {
  it(
    "1:1 and group messaging work with wrapped identity keys, including after an app lock",
    async () => {
      const alice = await createClientStack("hwalice");
      const bob = await createClientStack("hwbob");
      const carol = await createClientStack("hwcarol", {
        // A phone without secure hardware: software fallback only.
        hardwareKeys: new HardwareKeys({ native: null, software: new SoftwareKeyBackend(new MemorySecretStorage()) }),
      });
      for (const s of [alice, bob, carol]) await expectWrapped(s);
      await befriend(alice, bob, carol);
      expect((await carol.hardwareKeys!.securityLevel(IDENTITY_WRAP_ALIAS))?.level).toBe("SOFTWARE");
      expect((await alice.hardwareKeys!.securityLevel(IDENTITY_WRAP_ALIAS))?.level).toBe("STRONGBOX");

      // 1:1 both directions (X3DH uses the unwrapped identity key on both ends).
      const ab = `a→b ${crypto.randomUUID()}`;
      const ba = `b→a ${crypto.randomUUID()}`;
      await sendDirect(alice, bob, ab);
      await pumpAll([alice, bob]);
      await sendDirect(bob, alice, ba);
      await pumpAll([alice, bob]);
      expect(incoming(bob)).toContain(ab);
      expect(incoming(alice)).toContain(ba);

      // Group (sender keys distributed over the wrapped-identity 1:1 sessions).
      const groupId = await createSyncedGroup(alice, [bob, carol]);
      const g1 = `group ${crypto.randomUUID()}`;
      await carol.syncService.sendGroupOutgoing(groupId, g1);
      await pumpAll([alice, bob, carol]);
      expect(alice.groupTexts(groupId)).toContain(g1);
      expect(bob.groupTexts(groupId)).toContain(g1);
      for (const s of [alice, bob, carol]) await expectRecordsSealed(s, groupId, [alice, bob, carol].filter((x) => x !== s));

      // App lock on every phone: plaintext identity keys dropped; everything keeps working.
      for (const s of [alice, bob, carol]) (s.cryptoKeyStore as HardwareWrappedCryptoKeyStore).forgetCachedIdentityKey();
      const ca = `c→a after lock ${crypto.randomUUID()}`;
      await sendDirect(carol, alice, ca); // new session → needs both identity keys again
      const g2 = `group after lock ${crypto.randomUUID()}`;
      await bob.syncService.sendGroupOutgoing(groupId, g2);
      await pumpAll([alice, bob, carol]);
      expect(incoming(alice)).toContain(ca);
      expect(alice.groupTexts(groupId)).toContain(g2);
      expect(carol.groupTexts(groupId)).toContain(g2);
    },
    T,
  );

  it(
    "a phone whose hardware wrap key is gone cannot use its identity for new 1:1 or group sessions",
    async () => {
      const alice = await createClientStack("hwlosta");
      const bob = await createClientStack("hwlostb");
      const dave = await createClientStack("hwlostd");
      await befriend(alice, bob, dave);
      const groupId = await createSyncedGroup(alice, [bob]);
      // Before the loss Bob has a working 1:1 session with Alice and holds her group sender key.
      const before1 = `a→b before loss ${crypto.randomUUID()}`;
      await sendDirect(alice, bob, before1);
      const before2 = `group before loss ${crypto.randomUUID()}`;
      await alice.syncService.sendGroupOutgoing(groupId, before2);
      await pumpAll([alice, bob]);
      expect(incoming(bob)).toContain(before1);
      expect(bob.groupTexts(groupId)).toContain(before2);

      // Bob's hardware key is destroyed (wipe / different phone with the copied DB).
      const bobStore = bob.cryptoKeyStore as HardwareWrappedCryptoKeyStore;
      bobStore.forgetCachedIdentityKey();
      await bob.hardwareKeys!.deleteKey(IDENTITY_WRAP_ALIAS);
      await expect(bobStore.getIdentityPrivateKey()).rejects.toBeInstanceOf(IdentityKeyUnavailableError);

      // A new contact's first message (PreKey message) cannot be decrypted by Bob…
      const db = `d→b ${crypto.randomUUID()}`;
      await sendDirect(dave, bob, db);
      await pumpAll([bob, dave], 2).catch(() => undefined);
      expect(incoming(bob)).not.toContain(db);
      // …and Bob cannot start a new session to Dave either: nothing reaches Dave.
      const bd = `b→d ${crypto.randomUUID()}`;
      await sendDirect(bob, dave, bd).catch(() => undefined);
      await pumpAll([bob, dave], 2).catch(() => undefined);
      expect(incoming(dave)).not.toContain(bd);

      // The existing 1:1 session with Alice is sealed with the lost key too: no old chat decrypts.
      const old1 = `a→b old session after loss ${crypto.randomUUID()}`;
      await sendDirect(alice, bob, old1);
      await pumpAll([alice, bob], 2).catch(() => undefined);
      expect(incoming(bob)).not.toContain(old1);

      // Group parity. A group made after the loss needs new 1:1 sessions to Bob for the sender
      // key, so Bob gets nothing. In the group made before the loss Bob already holds Alice's
      // sender key, but it is sealed with the lost hardware-bound key, so the old group does not
      // decrypt either (a copied DB cannot read old groups).
      const g1 = `old group to lost bob ${crypto.randomUUID()}`;
      await alice.syncService.sendGroupOutgoing(groupId, g1).catch(() => undefined);
      const group2 = await createSyncedGroup(dave, [alice, bob], true);
      const g2 = `new group to lost bob ${crypto.randomUUID()}`;
      await dave.syncService.sendGroupOutgoing(group2, g2).catch(() => undefined);
      await pumpAll([alice, bob, dave], 3).catch(() => undefined);
      expect(bob.groupTexts(groupId)).not.toContain(g1);
      expect(bob.groupTexts(group2)).not.toContain(g2);
      // Control: the same sends reach Alice, whose key is intact — only Bob is cut off.
      expect(alice.groupTexts(group2)).toContain(g2);
    },
    T,
  );

  it(
    "a phone whose secure hardware fails gets a hard error and a warning — never a silent software identity",
    async () => {
      const native = new MemoryNativeKeyBackend("STRONGBOX");
      native.failAlways("generateWrapKey");
      const software = new SoftwareKeyBackend(new MemorySecretStorage());
      const hk = new HardwareKeys({ native, software });
      const warnings: string[] = [];
      hk.onHardwareFailure((f) => warnings.push(`${f.backend}:${f.operation}:${f.code}`));
      await expect(createClientStack("hwbroken", { hardwareKeys: hk })).rejects.toMatchObject({ code: "HARDWARE_FAILED" });
      expect(warnings).toEqual(["native:generate:HARDWARE_FAILED"]);
      expect(await software.hasKey(IDENTITY_WRAP_ALIAS)).toBe(false);

      // Once the hardware works again the same phone sets up on hardware and messages normally.
      native.failures.clear();
      const fixed = await createClientStack("hwfixed", { hardwareKeys: hk });
      const peer = await createClientStack("hwpeer");
      await befriend(fixed, peer);
      expect((await hk.securityLevel(IDENTITY_WRAP_ALIAS))?.backend).toBe("native");
      const m = `fixed→peer ${crypto.randomUUID()}`;
      await sendDirect(fixed, peer, m);
      await pumpAll([fixed, peer]);
      expect(incoming(peer)).toContain(m);
    },
    T,
  );
});
