import { generateProfileDownloadToken, hashProfileDownloadToken } from "@/lib/crypto/profile-photo-crypto";
/**
 * Server E2E: several real client stacks (real libsignal 1:1, real Sender Keys v2,
 * real GroupSync/GroupSenderKey/Inbound/SyncService) against a real GdotChat API
 * + Postgres started by lib/test/server-e2e/global-setup.ts.
 * Run with: npm run test:server-e2e
 */
import { describe, expect, it } from "vitest";

import { bytesToBase64, textToBytes } from "@/lib/crypto/encoding";
import { getSignalCryptoProvider } from "@/lib/crypto/resolve-signal-provider";
import {
  createSendingSenderKeyState,
  encryptSenderKey,
  serializeDistribution,
  serializeSenderKeyCiphertext,
  toDistribution,
  SENDER_KEY_MESSAGE_TYPE,
} from "@/lib/crypto/sender-keys";
import { serializeGroupControlPayload } from "@/lib/protocol/payload";
import { serializeSenderKeyRequest } from "@/lib/session/group-control-payload";
import { createClientStack, pumpAll, type ClientStack } from "@/lib/test/server-e2e/client-stack";

const T = 120_000;

async function sendDirect(from: ClientStack, to: ClientStack, plaintext: string) {
  const payload = await from.signalService.encryptOutgoing(to.userId, to.deviceId, plaintext);
  await from.messagesApi.send({
    recipientUserId: payload.recipientUserId,
    recipientDeviceId: payload.recipientDeviceId,
    messageType: payload.messageType,
    ciphertextBase64: payload.ciphertextBase64,
  });
}

/**
 * Creator creates the group like app/CreateGroup.tsx; every invited member then
 * learns about it at the same time and without having pulled its inbox first
 * (SignalR "created" event on some, start-up / list-load sync on others). Every
 * pair therefore initiates its 1:1 Signal session simultaneously and the first
 * messages cross — the scenario the libsignal trial-decrypt patch fixes.
 */
async function createSyncedGroup(creator: ClientStack, members: ClientStack[]) {
  const group = await creator.groupsApi.create({ memberUserIds: members.map((m) => m.userId) });
  await creator.groupSyncService.syncGroup(group.id, group);
  await Promise.all(
    members.map((m, i) =>
      i % 2 === 0
        ? // SignalR GroupMembershipChanged "created" → SyncService handler.
          m.syncService.handleGroupMembershipChanged({
            groupId: group.id,
            change: "created",
            actorUserId: creator.userId,
          })
        : // Start-up / group-list load path.
          m.syncService.syncGroups(),
    ),
  );
  await pumpAll([creator, ...members]);
  for (const m of members) {
    const active = await m.groupStore.listMembers(group.id, true);
    if (!active.some((x) => x.userId === m.userId)) throw new Error(`${m.label} did not sync`);
  }
  return group.id;
}

/** Every ordered pair can still encrypt/decrypt 1:1 over its (possibly crossed) session. */
async function expectAllPairSessionsHealthy(stacks: ClientStack[], rounds = 3) {
  for (let r = 0; r < rounds; r++) {
    for (const from of stacks) {
      for (const to of stacks) {
        if (from === to) continue;
        const text = `pair-${from.label}-${to.label}-${r}-${crypto.randomUUID()}`;
        const wire = await from.signalService.encryptOutgoing(to.userId, to.deviceId, text);
        const plain = await to.signalService.decryptIncoming(
          from.userId,
          from.deviceId,
          wire.messageType as 2 | 3,
          Uint8Array.from(Buffer.from(wire.ciphertextBase64, "base64")),
        );
        expect(plain).toBe(text);
      }
    }
  }
}

/** Control decisions `s` made since `mark` for messages authenticated as `from`. */
function controlsFrom(s: ClientStack, from: ClientStack, mark: number, kind: "distribution" | "request") {
  return s.controlLog
    .slice(mark)
    .filter(
      (c) => c.ctx.senderUserId === from.userId && "kind" in c.outcome && c.outcome.kind === kind,
    )
    .map((c) => ({ ...c.outcome, channel: c.ctx.channel }));
}

describe("group security (server E2E)", () => {
  it(
    "BUG-01: non-creator members (and a linked device) send; everyone decrypts",
    async () => {
      const alice = await createClientStack("alice");
      const bob = await createClientStack("bob");
      const carol = await createClientStack("carol");
      const groupId = await createSyncedGroup(alice, [bob, carol]);

      // Invited members got the membership from the server (no seeding).
      for (const s of [bob, carol]) {
        const members = await s.groupStore.listMembers(groupId, true);
        expect(members.map((m) => m.userId).sort()).toEqual(
          [alice.userId, bob.userId, carol.userId].sort(),
        );
      }

      const fromBob = `bob-${crypto.randomUUID()}`;
      await bob.syncService.sendGroupOutgoing(groupId, fromBob);
      await pumpAll([alice, bob, carol]);
      expect(alice.groupTexts(groupId)).toContain(fromBob);
      expect(carol.groupTexts(groupId)).toContain(fromBob);

      const fromCarol = `carol-${crypto.randomUUID()}`;
      await carol.syncService.sendGroupOutgoing(groupId, fromCarol);
      await pumpAll([alice, bob, carol]);
      expect(alice.groupTexts(groupId)).toContain(fromCarol);
      expect(bob.groupTexts(groupId)).toContain(fromCarol);

      // Alice links a second device; it syncs and both directions work.
      const alicePhone = await createClientStack("alicephone", { linkFrom: alice });
      await alicePhone.syncService.syncGroups();
      await pumpAll([alice, alicePhone, bob, carol]);
      const fromBob2 = `bob2-${crypto.randomUUID()}`;
      await bob.syncService.sendGroupOutgoing(groupId, fromBob2);
      const fromPhone = `phone-${crypto.randomUUID()}`;
      await pumpAll([alice, alicePhone, bob, carol]);
      await alicePhone.syncService.sendGroupOutgoing(groupId, fromPhone);
      await pumpAll([alice, alicePhone, bob, carol]);
      expect(alicePhone.groupTexts(groupId)).toContain(fromBob2);
      expect(bob.groupTexts(groupId)).toContain(fromPhone);
      expect(carol.groupTexts(groupId)).toContain(fromPhone);
      // Phase 3 round 1: the linked phone is Alice's own device — stored as her outgoing message.
      expect(alice.groupOwnTexts(groupId)).toContain(fromPhone);
      expect(alice.groupTexts(groupId)).not.toContain(fromPhone);
    },
    T,
  );

  it(
    "SEC-01: spoofed and replacement distributions are rejected over the real relay",
    async () => {
      const alice = await createClientStack("alice");
      const bob = await createClientStack("bob");
      const mallory = await createClientStack("mallory");
      const groupId = await createSyncedGroup(alice, [bob, mallory]);

      // 1) Mallory 1:1s Alice a distribution claiming to be Bob's.
      let mark = alice.controlLog.length;
      const fake = await createSendingSenderKeyState();
      await sendDirect(
        mallory,
        alice,
        serializeDistribution(toDistribution(groupId, bob.userId, bob.deviceId, fake)),
      );
      await pumpAll([alice]);
      expect(controlsFrom(alice, mallory, mark, "distribution")).toContainEqual(
        expect.objectContaining({ accepted: false, reason: "sender_mismatch", channel: "direct" }),
      );
      expect(await alice.senderKeyStore.get(groupId, bob.userId, bob.deviceId, fake.keyId)).toBeNull();

      // 2) Mallory tries to replace her own (sender, keyId) with new material.
      await mallory.syncService.sendGroupOutgoing(groupId, "m-hello");
      await pumpAll([alice, bob, mallory]);
      const own = (await mallory.senderKeyStore.getOwn(groupId, mallory.userId, mallory.deviceId))!;
      const replacement = await createSendingSenderKeyState(own.keyId);
      mark = alice.controlLog.length;
      await sendDirect(
        mallory,
        alice,
        serializeDistribution(toDistribution(groupId, mallory.userId, mallory.deviceId, replacement)),
      );
      await pumpAll([alice]);
      expect(controlsFrom(alice, mallory, mark, "distribution")).toContainEqual(
        expect.objectContaining({ accepted: false, reason: "conflicting_key" }),
      );

      // 3) Distribution through the group channel is never accepted.
      mark = alice.controlLog.length;
      await mallory.groupSenderKeyService.encryptAndSendGroupPlaintext(
        groupId,
        serializeDistribution(toDistribution(groupId, mallory.userId, mallory.deviceId, replacement)),
      );
      await pumpAll([alice]);
      expect(controlsFrom(alice, mallory, mark, "distribution")).toContainEqual(
        expect.objectContaining({ accepted: false, reason: "wrong_channel", channel: "group" }),
      );
      expect(controlsFrom(alice, mallory, mark, "distribution")).not.toContainEqual(
        expect.objectContaining({ accepted: true }),
      );

      // Legit traffic is unaffected.
      const real = `bob-real-${crypto.randomUUID()}`;
      await bob.syncService.sendGroupOutgoing(groupId, real);
      const m2 = `mallory-real-${crypto.randomUUID()}`;
      await mallory.syncService.sendGroupOutgoing(groupId, m2);
      await pumpAll([alice, bob, mallory]);
      expect(alice.groupTexts(groupId)).toEqual(expect.arrayContaining([real, m2]));
    },
    T,
  );

  it(
    "SEC-06: a removed member cannot obtain the post-rotation key; requests are rate-limited",
    async () => {
      const alice = await createClientStack("alice");
      const bob = await createClientStack("bob");
      const carol = await createClientStack("carol");
      const groupId = await createSyncedGroup(alice, [bob, carol]);

      await alice.groupsApi.removeMember(groupId, carol.userId);
      for (const s of [alice, bob, carol]) await s.groupSyncService.syncGroup(groupId);
      await pumpAll([alice, bob, carol]);
      const bobKey = (await bob.senderKeyStore.getOwn(groupId, bob.userId, bob.deviceId))!;

      let mark = bob.controlLog.length;
      await sendDirect(
        carol,
        bob,
        serializeSenderKeyRequest({ groupId, requesterUserId: carol.userId, requesterDeviceId: carol.deviceId }),
      );
      // Carol also tries to pass as Alice.
      await sendDirect(
        carol,
        bob,
        serializeSenderKeyRequest({ groupId, requesterUserId: alice.userId, requesterDeviceId: alice.deviceId }),
      );
      await pumpAll([alice, bob, carol]);
      // Carol is no longer a co-member, so Bob either rejects her requests outright
      // (sender_not_member / sender_mismatch) or never treats them as group control
      // at all (held as a message request). He never replies.
      const fromCarol = controlsFrom(bob, carol, mark, "request");
      expect(fromCarol.some((r) => "replied" in r && r.replied)).toBe(false);
      const held = (await bob.quarantineStore.listPendingMessageRequests()).filter(
        (q) => q.senderUserId === carol.userId,
      );
      expect(fromCarol.length + held.length).toBe(2);
      expect(await carol.senderKeyStore.get(groupId, bob.userId, bob.deviceId, bobKey.keyId)).toBeNull();

      const secret = `post-rotation-${crypto.randomUUID()}`;
      await bob.syncService.sendGroupOutgoing(groupId, secret);
      await pumpAll([alice, bob, carol]);
      expect(alice.groupTexts(groupId)).toContain(secret);
      expect(carol.groupTexts(groupId)).not.toContain(secret);

      // Two quick requests from a legit member: the second is throttled.
      const req = serializeSenderKeyRequest({ groupId, requesterUserId: alice.userId, requesterDeviceId: alice.deviceId });
      mark = bob.controlLog.length;
      await sendDirect(alice, bob, req);
      await sendDirect(alice, bob, req);
      await pumpAll([bob]);
      const fromAlice = controlsFrom(bob, alice, mark, "request");
      expect(fromAlice).toHaveLength(2);
      expect(fromAlice.at(-1)).toMatchObject({ replied: false, reason: "rate_limited" });
    },
    T,
  );

  it(
    "SEC-05: a member holding Bob's chain key cannot forge Bob's messages or control events",
    async () => {
      const alice = await createClientStack("alice");
      const bob = await createClientStack("bob");
      const mallory = await createClientStack("mallory");
      const groupId = await createSyncedGroup(alice, [bob, mallory]);
      await bob.syncService.sendGroupOutgoing(groupId, "bob-first");
      await pumpAll([alice, bob, mallory]);
      expect(mallory.groupTexts(groupId)).toContain("bob-first");

      // Mallory has Bob's receive state (chain key + Bob's PUBLIC signing key only).
      const bobState = (await mallory.senderKeyStore.get(groupId, bob.userId, bob.deviceId))!;
      expect(bobState.signingPrivateKey).toBeNull();
      const malloryKeys = await getSignalCryptoProvider().generateEcKeyPair();
      const forge = async (plaintext: string) => {
        const { wire } = await encryptSenderKey(
          { ...bobState, signingPrivateKey: malloryKeys.privateKey },
          textToBytes(plaintext),
        );
        return wire;
      };
      // A malicious relay re-labels Mallory's forgery as coming from Bob.
      const inject = async (wireJson: string) => {
        const env = {
          id: crypto.randomUUID(),
          groupId,
          senderUserId: bob.userId,
          senderDeviceId: bob.deviceId,
          messageType: SENDER_KEY_MESSAGE_TYPE,
          ciphertextBase64: bytesToBase64(textToBytes(wireJson)),
          createdAt: new Date().toISOString(),
        };
        expect(
          await alice.groupSenderKeyService.tryDecryptGroupCiphertext(env),
        ).toBe("failed");
        try {
          await alice.inbound.processEnvelope(env as never);
        } catch {
          // ack of an envelope id the real server never issued may 404 — irrelevant here
        }
      };

      const before = alice.groupTexts(groupId).length;
      await inject(serializeSenderKeyCiphertext(await forge("forged text from bob")));
      const forgedControl = await forge(
        serializeGroupControlPayload({ event: "removed", actorUserId: bob.userId, subjectUserId: alice.userId }),
      );
      await inject(serializeSenderKeyCiphertext(forgedControl));
      const { signatureB64: _sig, ...unsigned } = await forge("unsigned forgery");
      await inject(JSON.stringify(unsigned));
      await inject(JSON.stringify({ ...(await forge("legacy")), v: 1, macB64: bytesToBase64(new Uint8Array(32)) }));

      expect(alice.groupTexts(groupId).length).toBe(before);
      expect([...alice.messageStore.messages.values()].some((m) => m.plaintext.includes("forged"))).toBe(false);
      expect(
        [...alice.messageStore.messages.values()].some(
          (m) => m.senderDeviceId === "system" && m.plaintext.toLowerCase().includes("removed"),
        ),
      ).toBe(false);
      expect((await alice.groupStore.listMembers(groupId, true)).map((m) => m.userId)).toContain(alice.userId);

      // Bob's genuine next message (same iteration the forger used) still decrypts.
      const genuine = `bob-genuine-${crypto.randomUUID()}`;
      await bob.syncService.sendGroupOutgoing(groupId, genuine);
      await pumpAll([alice, bob, mallory]);
      expect(alice.groupTexts(groupId)).toContain(genuine);
    },
    T,
  );

  it(
    "simultaneous join: 5 members start at once, every 1:1 session keeps working afterwards",
    async () => {
      const members = await Promise.all(["alice", "bob", "carol", "dave", "erin"].map((n) => createClientStack(n)));
      const [alice, ...others] = members as [ClientStack, ...ClientStack[]];
      const groupId = await createSyncedGroup(alice, others);

      // Everyone has everyone's sender key: each member sends, all the others decrypt.
      for (const sender of members) {
        const text = `from-${sender.label}-${crypto.randomUUID()}`;
        await sender.syncService.sendGroupOutgoing(groupId, text);
        await pumpAll(members);
        for (const r of members) {
          if (r !== sender) expect(r.groupTexts(groupId)).toContain(text);
        }
      }
      // Underlying pairwise Signal sessions are intact in both directions, repeatedly.
      await expectAllPairSessionsHealthy(members);

      // A key rotation after removal (more 1:1 traffic over the same sessions) still works.
      await alice.groupsApi.removeMember(groupId, others[3]!.userId);
      const remaining = members.filter((m) => m !== others[3]);
      for (const s of members) await s.groupSyncService.syncGroup(groupId);
      await pumpAll(members);
      const after = `after-removal-${crypto.randomUUID()}`;
      await others[0]!.syncService.sendGroupOutgoing(groupId, after);
      await pumpAll(members);
      for (const r of remaining) if (r !== others[0]) expect(r.groupTexts(groupId)).toContain(after);
      expect(others[3]!.groupTexts(groupId)).not.toContain(after);
      await expectAllPairSessionsHealthy(remaining, 2);
    },
    T,
  );

  it(
    "BUG-03: group attachment stays until the last of 3 recipients downloads",
    async () => {
      const alice = await createClientStack("alice");
      const bob = await createClientStack("bob");
      const carol = await createClientStack("carol");
      const dave = await createClientStack("dave");
      const all = [alice, bob, carol, dave];
      const groupId = await createSyncedGroup(alice, [bob, carol, dave]);

      const plainSize = 64;
      const dlToken = generateProfileDownloadToken();
      const dlHash = hashProfileDownloadToken(dlToken);
      const created = await alice.attachmentsApi.create({ sizeBytes: plainSize, groupId }, dlHash);
      const cipher = crypto.getRandomValues(new Uint8Array(plainSize + 16));
      await alice.attachmentsApi.putChunk(created.attachmentId, 0, cipher);
      await alice.attachmentsApi.complete(created.attachmentId);
      await alice.syncService.sendGroupOutgoing(groupId, `att:${created.attachmentId}`);
      await pumpAll(all);

      const recipients = [bob, carol, dave];
      for (const [i, r] of recipients.entries()) {
        const ref = r.groupTexts(groupId).find((t) => t.startsWith("att:"));
        expect(ref).toBe(`att:${created.attachmentId}`);
        const bytes = await r.attachmentsApi.getAnonymousChunk(created.attachmentId, 0, dlToken);
        expect(Buffer.from(bytes).equals(Buffer.from(cipher))).toBe(true);
        if (i < recipients.length - 1) {
          // Still there for the others.
          expect((await recipients[i + 1]!.attachmentsApi.getStatus(created.attachmentId)).status).toBe("ready");
        }
      }
      await expect(bob.attachmentsApi.getAnonymousChunk(created.attachmentId, 0, "BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB=")).rejects.toMatchObject({ status: 404 });
    },
    T,
  );
});
