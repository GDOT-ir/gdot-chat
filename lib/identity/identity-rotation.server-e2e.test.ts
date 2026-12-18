/**
 * Server E2E (round 3 item 2): rotating a phone's identity private key re-seals every stored
 * Signal session and sender-key secret, so 1:1 AND group chats keep working afterwards, while the
 * old key can no longer open any record. Fresh stacks per test (isolated fixtures).
 */
import { describe, expect, it } from "vitest";

import { ensureConversation } from "@/lib/auth/start-conversation";
import {
  RECORD_PURPOSE_SENDER_KEY,
  RECORD_PURPOSE_SESSION,
  RecordCipher,
  RecordUnavailableError,
  memoryRecordRepo,
  rotateIdentityKeyAndRecords,
  senderKeyAad,
  sessionAad,
} from "@/lib/identity/record-protection";
import type { HardwareWrappedCryptoKeyStore } from "@/lib/identity/identity-key-protector";
import type { MemorySenderKeyStore } from "@/lib/db/sender-key-store";
import type { MemorySessionStore } from "@/lib/test/memory-stores";
import { createClientStack, pumpAll, type ClientStack } from "@/lib/test/server-e2e/client-stack";

const T = 120_000;

async function befriend(...stacks: ClientStack[]) {
  for (const a of stacks)
    for (const b of stacks)
      if (a !== b) await ensureConversation({ conversationStore: a.conversationStore, peerUserId: b.userId, peerUsername: b.username, peerDeviceId: b.deviceId });
}

async function sendDirect(from: ClientStack, to: ClientStack, text: string) {
  const conv = await ensureConversation({ conversationStore: from.conversationStore, peerUserId: to.userId, peerUsername: to.username, peerDeviceId: to.deviceId });
  await from.syncService.sendOutgoing(conv.id, text);
}

const incoming = (s: ClientStack) => [...s.messageStore.messages.values()].filter((m) => m.direction === "incoming").map((m) => m.plaintext);
const rawSessions = (s: ClientStack) => s.stores.sessionStore as MemorySessionStore;
const rawSenderKeys = (s: ClientStack) => s.stores.senderKeyStore as MemorySenderKeyStore;

describe("identity-key rotation re-encrypts all records (server E2E)", () => {
  it(
    "after rotation 1:1 and group traffic still decrypts both ways; the old key opens no record",
    async () => {
      const alice = await createClientStack("rotalice");
      const bob = await createClientStack("rotbob");
      const carol = await createClientStack("rotcarol");
      await befriend(alice, bob);
      const all = [alice, bob, carol];

      await sendDirect(alice, bob, `hi ${crypto.randomUUID()}`);
      await pumpAll(all);
      await sendDirect(bob, alice, `hey ${crypto.randomUUID()}`);
      await pumpAll(all);
      const group = await alice.groupsApi.create({ memberUserIds: [bob.userId, carol.userId] });
      await alice.groupSyncService.syncGroup(group.id, group);
      await bob.syncService.syncGroups();
      await carol.syncService.syncGroups();
      await pumpAll(all);
      for (const s of all) await s.syncService.sendGroupOutgoing(group.id, `before from ${s.label} ${crypto.randomUUID()}`);
      await pumpAll(all);
      expect(alice.groupTexts(group.id)).toHaveLength(2);

      expect(alice.hardwareKeys).not.toBeNull(); // records are sealed like in the app
      const oldKey = (await alice.cryptoKeyStore.getIdentityPrivateKey())!;
      const sessionsBefore = (await rawSessions(alice).listAllRaw()).length;
      const skBefore = (await rawSenderKeys(alice).listAllRaw()).length;
      expect(sessionsBefore).toBeGreaterThanOrEqual(2);
      expect(skBefore).toBeGreaterThanOrEqual(3);

      const res = await rotateIdentityKeyAndRecords({
        repo: memoryRecordRepo(rawSessions(alice), rawSenderKeys(alice), alice.stores.libSignalSenderKeyStore),
        cryptoKeyStore: alice.cryptoKeyStore,
        newIdentityPrivateKey: crypto.getRandomValues(new Uint8Array(32)),
      });
      expect(res).toEqual({ sessions: sessionsBefore, senderKeys: skBefore });

      // The old key opens nothing any more.
      const oldCipher = new RecordCipher(async () => new Uint8Array(oldKey));
      for (const r of await rawSessions(alice).listAllRaw())
        await expect(oldCipher.open(RECORD_PURPOSE_SESSION, sessionAad(r.peerDeviceId), r.serialized)).rejects.toBeInstanceOf(RecordUnavailableError);
      for (const r of await rawSenderKeys(alice).listAllRaw())
        await expect(oldCipher.open(RECORD_PURPOSE_SENDER_KEY, senderKeyAad(r, "chain_key"), r.chainKey)).rejects.toBeInstanceOf(RecordUnavailableError);

      // Everything keeps flowing over the re-sealed state (also from a cold cache).
      (alice.cryptoKeyStore as HardwareWrappedCryptoKeyStore).forgetCachedIdentityKey();
      const d1 = `after b→a ${crypto.randomUUID()}`;
      await sendDirect(bob, alice, d1);
      await pumpAll(all);
      expect(incoming(alice)).toContain(d1);
      const d2 = `after a→b ${crypto.randomUUID()}`;
      await sendDirect(alice, bob, d2);
      await pumpAll(all);
      expect(incoming(bob)).toContain(d2);

      const g1 = `after from bob ${crypto.randomUUID()}`;
      await bob.syncService.sendGroupOutgoing(group.id, g1);
      const g2 = `after from carol ${crypto.randomUUID()}`;
      await carol.syncService.sendGroupOutgoing(group.id, g2);
      await pumpAll(all);
      expect(alice.groupTexts(group.id)).toEqual(expect.arrayContaining([g1, g2]));
      const g3 = `after from alice ${crypto.randomUUID()}`;
      await alice.syncService.sendGroupOutgoing(group.id, g3);
      await pumpAll(all);
      expect(bob.groupTexts(group.id)).toContain(g3);
      expect(carol.groupTexts(group.id)).toContain(g3);
    },
    T,
  );
});
