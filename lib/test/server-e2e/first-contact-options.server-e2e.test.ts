/**
 * SEC-95 + SEC-93 + FEAT-47 live server E2E tests (isolated fixtures):
 *   (a) Two cold contacts-only users: unconsented send blocked (0 identified envelopes);
 *       consented first message sends identified ONCE carrying Alice's dk; Bob's reply is
 *       strictly sealed carrying Bob's dk; subsequent messages & SEC-93 control messages
 *       flow strictly sealed in both directions.
 *   (b) Contact QR bootstrap: Bob creates a signed gdotchat://contact#<base64url> invite;
 *       Alice verifies it against Bob's server-backed verified device list, stores dk,
 *       and sends strictly sealed — ZERO identified envelopes ever.
 *   (c) Shared-group peer_delivery_key bootstrap: Bob shares his 1:1 dk via E2EE group
 *       control payload; Alice ingests it and sends 1:1 strictly sealed — ZERO identified ever.
 */
import { describe, expect, it, vi } from "vitest";

import { SealedSenderApi } from "@/lib/api/sealed-sender-api";
import type { SignalService } from "@/lib/crypto/signal-service";
import { bytesToBase64 } from "@/lib/crypto/encoding";
import { ConversationStore } from "@/lib/db/conversation-store";
import { MemoryGroupStore } from "@/lib/db/group-store";
import { MessageStore } from "@/lib/db/message-store";
import { MigrationRunner } from "@/lib/db/migration-runner";
import { OutboxStore } from "@/lib/db/outbox-store";
import { SqlSealedSenderStore } from "@/lib/db/sealed-sender-store";
import { MemorySenderKeyStore } from "@/lib/db/sender-key-store";
import {
  acceptContactInvite,
  createSignedContactInvite,
  encodeContactInviteLink,
} from "@/lib/identity/contact-qr";
import { GroupSenderKeyService } from "@/lib/session/group-sender-key-service";
import { serializePeerDeliveryKey } from "@/lib/session/group-state-payload";
import { dispatchPlaintext } from "@/lib/session/inbound/dispatch";
import {
  MemorySealedControlOutboxStore,
  SealedControlSender,
} from "@/lib/session/sealed-sender/control-send";
import { SqlFirstContactConsentStore } from "@/lib/session/sealed-sender/first-contact-consent";
import {
  PeerSealedDeliveryPendingError,
  SealedSenderService,
} from "@/lib/session/sealed-sender-service";
import { SyncOutgoingSender } from "@/lib/session/sync/outgoing-sender";
import { SqliteCliDatabase } from "@/lib/test/sqlite-cli-database";
import { newMikUser } from "./mik-phone";
import type { GroupsApi } from "@/lib/api/groups-api";
import { ensureConversation } from "@/lib/auth/start-conversation";
import type { QuarantinedEnvelope } from "@/lib/db/envelope-quarantine-store";
import { PREDECRYPTED_QUARANTINE_MESSAGE_TYPE } from "@/lib/session/inbound/types";
import { createClientStack, pumpAll } from "./client-stack";

type OutgoingSenderHost = ConstructorParameters<typeof SyncOutgoingSender>[0];

const API_BASE = (process.env.EXPO_PUBLIC_API_URL || "http://127.0.0.1:5066/v1").replace(/\/v1\/?$/, "");

async function fetchServerInfo() {
  const res = await fetch(API_BASE + "/v1/server/info", { headers: { "X-Gdot-Client": "1.0.0" } });
  expect(res.status).toBe(200);
  return (await res.json()) as { serverId: string; sealedSender: boolean; senderCertPublicKey: string | null };
}

function makeSealed(
  api: SealedSenderApi,
  store: SqlSealedSenderStore,
  info: { serverId: string; senderCertPublicKey: string | null },
  local: { userId: string; deviceId: string; identityPublicKey: Uint8Array; identityPrivateKey: Uint8Array },
  peer: { userId: string; deviceId: string; identityPublicKey: Uint8Array },
) {
  return new SealedSenderService({
    api,
    store,
    getServerConfig: () => ({ serverId: info.serverId, senderCertPublicKey: info.senderCertPublicKey }),
    getLocalIdentity: async () => local,
    lookupVerifiedDevice: async (u, d) =>
      u === peer.userId && d === peer.deviceId
        ? { active: true, identityKey: peer.identityPublicKey }
        : null,
  });
}

function makeFakeSignal(
  localUserId: string,
  localDeviceId: string,
  peerUserId: string,
  peerDeviceId: string,
): SignalService {
  return {
    encryptOutgoing: async (_u: string, _d: string, plaintext: string) => ({
      recipientUserId: peerUserId,
      recipientDeviceId: peerDeviceId,
      messageType: 3,
      ciphertextBase64: bytesToBase64(new TextEncoder().encode(plaintext)),
    }),
    decryptIncoming: async (_u: string, _d: string, _t: number, ct: string) =>
      new TextDecoder().decode(Buffer.from(ct, "base64")),
    localIdentity: () => ({ userId: localUserId, deviceId: localDeviceId }),
  } as unknown as SignalService;
}

describe("First-contact options 5 + 1 + 3 (live server E2E)", () => {
  it("(a) cold contacts-only: unconsented blocked, consented sends 1 identified w/ dk, reply + follow-up + SEC-93 control are sealed", async () => {
    const info = await fetchServerInfo();
    expect(info.sealedSender).toBe(true);
    expect(info.senderCertPublicKey).toBeTruthy();

    const alice = await newMikUser("fc5_alice");
    const bob = await newMikUser("fc5_bob");
    const dbA = new SqliteCliDatabase();
    const dbB = new SqliteCliDatabase();
    await dbA.open();
    await dbB.open();
    await new MigrationRunner().runMigrations(dbA);
    await new MigrationRunner().runMigrations(dbB);

    try {
      const alicePriv = (await alice.phone.cryptoKeyStore.getIdentityPrivateKey())!;
      const bobPriv = (await bob.phone.cryptoKeyStore.getIdentityPrivateKey())!;

      const aliceSealed = makeSealed(
        new SealedSenderApi(alice.stack.apiClient),
        new SqlSealedSenderStore(dbA),
        info,
        { userId: alice.stack.userId, deviceId: alice.phone.deviceId, identityPublicKey: alice.phone.identityKey, identityPrivateKey: alicePriv },
        { userId: bob.stack.userId, deviceId: bob.phone.deviceId, identityPublicKey: bob.phone.identityKey },
      );
      const bobSealed = makeSealed(
        new SealedSenderApi(bob.stack.apiClient),
        new SqlSealedSenderStore(dbB),
        info,
        { userId: bob.stack.userId, deviceId: bob.phone.deviceId, identityPublicKey: bob.phone.identityKey, identityPrivateKey: bobPriv },
        { userId: alice.stack.userId, deviceId: alice.phone.deviceId, identityPublicKey: alice.phone.identityKey },
      );

      await aliceSealed.ensureRegistered();
      await bobSealed.ensureRegistered();
      // Ensure both are strictly contacts-only (allowUnidentifiedFromAnyone = false).
      await aliceSealed.setPolicy("contacts");
      await bobSealed.setPolicy("contacts");

      const aliceConsentStore = new SqlFirstContactConsentStore(dbA);
      const aliceOutbox = new OutboxStore(dbA);
      const aliceMsgs = new MessageStore(dbA);
      const aliceConvs = new ConversationStore(dbA);
      const bobOutbox = new OutboxStore(dbB);
      const bobMsgs = new MessageStore(dbB);
      const bobConvs = new ConversationStore(dbB);

      const convA = "conv:" + bob.stack.userId;
      const convB = "conv:" + alice.stack.userId;
      await aliceConvs.upsert({
        id: convA, peerUserId: bob.stack.userId, peerUsername: bob.acct.username,
        peerDeviceId: bob.phone.deviceId, lastMessagePreview: "", lastMessageAt: Date.now(), unreadCount: 0,
      });
      await bobConvs.upsert({
        id: convB, peerUserId: alice.stack.userId, peerUsername: alice.acct.username,
        peerDeviceId: alice.phone.deviceId, lastMessagePreview: "", lastMessageAt: Date.now(), unreadCount: 0,
      });

      const sendSpyA = vi.spyOn(alice.stack.messagesApi, "send");
      const sendSpyB = vi.spyOn(bob.stack.messagesApi, "send");

      aliceSealed.setOnPeerDeliveryKeyAvailable((deviceId) => {
        if (deviceId === bob.phone.deviceId) {
          void aliceConsentStore.revokeByPeer(bob.stack.userId);
        }
      });

      const aliceOutgoing = new SyncOutgoingSender({
        messagesApi: alice.stack.messagesApi,
        signalService: makeFakeSignal(alice.stack.userId, alice.phone.deviceId, bob.stack.userId, bob.phone.deviceId),
        messageStore: aliceMsgs,
        conversationStore: aliceConvs,
        identityStore: {
          getLocalIdentity: async () => ({
            userId: alice.stack.userId, deviceId: alice.phone.deviceId,
            username: alice.acct.username, registrationId: alice.phone.registrationId,
            identityKeyPublic: alice.phone.identityKey,
          }),
        },
        outboxStore: aliceOutbox,
        deviceDirectory: null,
        getGroupSenderKeyService: () => null,
        getDisappearing: () => null,
        getSealedSender: () => aliceSealed,
        getFirstContactConsentStore: () => aliceConsentStore,
        clock: () => Date.now(),
        incOutboundInFlight: () => undefined,
        decOutboundInFlight: () => undefined,
      } as unknown as OutgoingSenderHost);

      const bobOutgoing = new SyncOutgoingSender({
        messagesApi: bob.stack.messagesApi,
        signalService: makeFakeSignal(bob.stack.userId, bob.phone.deviceId, alice.stack.userId, alice.phone.deviceId),
        messageStore: bobMsgs,
        conversationStore: bobConvs,
        identityStore: {
          getLocalIdentity: async () => ({
            userId: bob.stack.userId, deviceId: bob.phone.deviceId,
            username: bob.acct.username, registrationId: bob.phone.registrationId,
            identityKeyPublic: bob.phone.identityKey,
          }),
        },
        outboxStore: bobOutbox,
        deviceDirectory: null,
        getGroupSenderKeyService: () => null,
        getDisappearing: () => null,
        getSealedSender: () => bobSealed,
        clock: () => Date.now(),
        incOutboundInFlight: () => undefined,
        decOutboundInFlight: () => undefined,
      } as unknown as OutgoingSenderHost);

      // 1. Unconsented first contact MUST be blocked (0 identified envelopes).
      expect(await aliceOutgoing.needsFirstContactConsent(convA)).toBe(true);
      const pBlocked = await aliceOutgoing.prepareOutgoingText(convA, "unconsented-first");
      await aliceOutgoing.deliverOutgoingText(pBlocked);
      expect(sendSpyA).toHaveBeenCalledTimes(0);
      expect(await bob.stack.messagesApi.getPending(20)).toHaveLength(0);

      // 2. Regression + SEC-99 Option A: stranger CAN reach contacts-only Bob ONCE Alice explicitly confirms,
      //    and consent is IMMEDIATELY consumed after that single identified message is accepted.
      const flushed = await aliceOutgoing.confirmFirstContactIdentified(convA);
      expect(flushed.flushed).toBe(1);
      expect(await aliceConsentStore.isConsented(convA)).toBe(false);
      expect(await aliceOutgoing.needsFirstContactConsent(convA)).toBe(true);
      expect(sendSpyA).toHaveBeenCalledTimes(1);

      // 2b. SEC-99 strict one-shot: a 2nd message before Bob replies MUST wait (0 extra identified sends).
      const pSecond = await aliceOutgoing.prepareOutgoingText(convA, "second-before-reply");
      await aliceOutgoing.deliverOutgoingText(pSecond);
      expect(sendSpyA).toHaveBeenCalledTimes(1);

      const bobInbox1 = await bob.stack.messagesApi.getPending(20);
      expect(bobInbox1).toHaveLength(1);
      expect(bobInbox1[0].sealed).toBe(false);

      // Bob decrypts and learns Alice's dk from rawObj.dk.
      const firstPlaintext = new TextDecoder().decode(Buffer.from(bobInbox1[0].ciphertextBase64, "base64"));
      const firstObj = JSON.parse(firstPlaintext) as { t: string; text?: string; body?: string; dk?: string; dkt?: number };
      expect(firstObj.text ?? firstObj.body).toBe("unconsented-first");
      expect(typeof firstObj.dk).toBe("string");
      await bobSealed.rememberPeerDeliveryKey(alice.phone.deviceId, firstObj.dk!, firstObj.dkt);
      await bob.stack.messagesApi.ack(bobInbox1[0].id);

      // 3. Bob replies -> MUST be strictly sealed carrying Bob's dk.
      const pReply = await bobOutgoing.prepareOutgoingText(convB, "hey-alice-sealed-reply");
      await bobOutgoing.deliverOutgoingText(pReply);
      expect(sendSpyB).toHaveBeenCalledTimes(0);

      const aliceInbox1 = await alice.stack.messagesApi.getPending(20);
      expect(aliceInbox1).toHaveLength(1);
      expect(aliceInbox1[0].sealed).toBe(true);
      expect(aliceInbox1[0].senderUserId).toBeNull();
      const openedReply = await aliceSealed.unsealInboundEnvelope(aliceInbox1[0]);
      const replyPlaintext = new TextDecoder().decode(Buffer.from(openedReply.envelope.ciphertextBase64, "base64"));
      const replyObj = JSON.parse(replyPlaintext) as { t: string; text?: string; body?: string; dk?: string; dkt?: number };
      expect(replyObj.text ?? replyObj.body).toBe("hey-alice-sealed-reply");
      expect(typeof replyObj.dk).toBe("string");

      // Dispatch stores Bob's dk (and triggers consent revocation on Alice).
      await dispatchPlaintext(
        {
          deps: {
            sealedSender: aliceSealed,
            messagesApi: alice.stack.messagesApi,
            messageStore: aliceMsgs,
            conversationStore: aliceConvs,
            disappearing: null,
            groupStore: null,
            groupSenderKeyService: null,
            reactionStore: null,
            attachmentStore: null,
            identityStore: { getLocalIdentity: async () => ({ userId: alice.stack.userId, deviceId: alice.phone.deviceId }) },
            blockedSenderStore: null,
            onMessagesChanged: () => undefined,
            notifyMessagesChanged: () => undefined,
            onPeerDeliveryKeyLearned: () => undefined,
            emitMessageChange: () => undefined,
          },
          clock: () => Date.now(),
        } as unknown as Parameters<typeof dispatchPlaintext>[0],
        openedReply.envelope,
        (await aliceConvs.getById(convA))!,
        replyPlaintext,
        { skipAck: true },
      );
      expect(await aliceConsentStore.isConsented(convA)).toBe(false);

      // 4. Mirror SyncService's onPeerDeliveryKeyAvailable callback: once Bob's dk arrives,
      //    "second-before-reply" drains strictly sealed, and follow-up traffic flows strictly sealed too.
      aliceOutgoing.resetPeerSealedBackoff(bob.phone.deviceId);
      const drained = await aliceOutgoing.flushWaitingForPeerKey(convA, bob.phone.deviceId, true);
      expect(drained.flushed).toBe(1);
      expect(drained.waiting).toBe(0);

      const pNext = await aliceOutgoing.prepareOutgoingText(convA, "alice-now-sealed");
      await aliceOutgoing.deliverOutgoingText(pNext);
      expect(sendSpyA).toHaveBeenCalledTimes(1); // STILL 1 total ever!

      const bobInbox2 = await bob.stack.messagesApi.getPending(20);
      expect(bobInbox2).toHaveLength(2);
      for (const env of bobInbox2) {
        expect(env.sealed).toBe(true);
        expect(env.senderUserId).toBeNull();
        await bob.stack.messagesApi.ack(env.id);
      }

      // 5. SEC-93 control message after bootstrap flows strictly sealed.
      const ctrlSender = new SealedControlSender({
        messagesApi: alice.stack.messagesApi,
        store: new MemorySealedControlOutboxStore(),
      });
      ctrlSender.setSealedSender(aliceSealed);
      const ctrlRes = await ctrlSender.send({
        kind: "contact_trust",
        recipientUserId: bob.stack.userId,
        recipientDeviceId: bob.phone.deviceId,
        messageType: 3,
        ciphertextBase64: bytesToBase64(new TextEncoder().encode("ctrl-after-bootstrap")),
      });
      expect(ctrlRes.queued).toBe(false);
      expect(sendSpyA).toHaveBeenCalledTimes(1); // Still 1!
      const bobInbox3 = await bob.stack.messagesApi.getPending(20);
      expect(bobInbox3).toHaveLength(1);
      expect(bobInbox3[0].sealed).toBe(true);
    } finally {
      await dbA.close();
      await dbB.close();
    }
  });

  it("(b) QR bootstrap: ZERO identified envelopes ever", async () => {
    const info = await fetchServerInfo();
    const alice = await newMikUser("fc1_alice");
    const bob = await newMikUser("fc1_bob");
    const dbA = new SqliteCliDatabase();
    const dbB = new SqliteCliDatabase();
    await dbA.open();
    await dbB.open();
    await new MigrationRunner().runMigrations(dbA);
    await new MigrationRunner().runMigrations(dbB);

    try {
      const alicePriv = (await alice.phone.cryptoKeyStore.getIdentityPrivateKey())!;
      const bobPriv = (await bob.phone.cryptoKeyStore.getIdentityPrivateKey())!;
      const aliceSealed = makeSealed(
        new SealedSenderApi(alice.stack.apiClient), new SqlSealedSenderStore(dbA), info,
        { userId: alice.stack.userId, deviceId: alice.phone.deviceId, identityPublicKey: alice.phone.identityKey, identityPrivateKey: alicePriv },
        { userId: bob.stack.userId, deviceId: bob.phone.deviceId, identityPublicKey: bob.phone.identityKey },
      );
      const bobSealed = makeSealed(
        new SealedSenderApi(bob.stack.apiClient), new SqlSealedSenderStore(dbB), info,
        { userId: bob.stack.userId, deviceId: bob.phone.deviceId, identityPublicKey: bob.phone.identityKey, identityPrivateKey: bobPriv },
        { userId: alice.stack.userId, deviceId: alice.phone.deviceId, identityPublicKey: alice.phone.identityKey },
      );
      await aliceSealed.ensureRegistered();
      await bobSealed.ensureRegistered();
      await bobSealed.setPolicy("contacts");

      // Bob signs his fragment-only contact QR invite using his real account USK.
      const bobDk = await bobSealed.getOwnDeliveryKeyBase64();
      const invite = createSignedContactInvite({
        userId: bob.stack.userId,
        serverDomain: "",
        devices: [{ deviceId: bob.phone.deviceId, dk: bobDk }],
        mikPublic: bob.acct.mikPublic,
        uskSeed: bob.acct.uskSeed,
      });
      const link = encodeContactInviteLink(invite);
      expect(link.startsWith("gdotchat://contact#")).toBe(true);
      expect(link.includes("?")).toBe(false);

      // Alice verifies against Bob's verified device list and stores Bob's dk.
      await alice.stack.peerDirectory.verifiedDevices(bob.stack.userId, { force: true });
      const accepted = await acceptContactInvite(link, {
        localUserId: alice.stack.userId,
        peerDirectory: alice.stack.peerDirectory,
        deviceListStore: alice.stack.stores.deviceListStore,
        rememberPeerDeliveryKey: (d, k, u) => aliceSealed.rememberPeerDeliveryKey(d, k, u),
      });
      expect(accepted.ok).toBe(true);

      const sendSpy = vi.spyOn(alice.stack.messagesApi, "send");
      await aliceSealed.sendSealedMessageOrThrow({
        recipientUserId: bob.stack.userId,
        recipientDeviceId: bob.phone.deviceId,
        messageType: 3,
        ciphertextBase64: bytesToBase64(new TextEncoder().encode("sealed-via-qr")),
      });
      expect(sendSpy).toHaveBeenCalledTimes(0);

      const bobInbox = await bob.stack.messagesApi.getPending(20);
      expect(bobInbox).toHaveLength(1);
      expect(bobInbox[0].sealed).toBe(true);
      expect(bobInbox[0].senderUserId).toBeNull();
    } finally {
      await dbA.close();
      await dbB.close();
    }
  });

  it("(c) shared-group peer_delivery_key bootstrap: ZERO identified envelopes ever", async () => {
    const info = await fetchServerInfo();
    const alice = await newMikUser("fc3_alice");
    const bob = await newMikUser("fc3_bob");
    const dbA = new SqliteCliDatabase();
    const dbB = new SqliteCliDatabase();
    await dbA.open();
    await dbB.open();
    await new MigrationRunner().runMigrations(dbA);
    await new MigrationRunner().runMigrations(dbB);

    try {
      const alicePriv = (await alice.phone.cryptoKeyStore.getIdentityPrivateKey())!;
      const bobPriv = (await bob.phone.cryptoKeyStore.getIdentityPrivateKey())!;
      const aliceSealed = makeSealed(
        new SealedSenderApi(alice.stack.apiClient), new SqlSealedSenderStore(dbA), info,
        { userId: alice.stack.userId, deviceId: alice.phone.deviceId, identityPublicKey: alice.phone.identityKey, identityPrivateKey: alicePriv },
        { userId: bob.stack.userId, deviceId: bob.phone.deviceId, identityPublicKey: bob.phone.identityKey },
      );
      const bobSealed = makeSealed(
        new SealedSenderApi(bob.stack.apiClient), new SqlSealedSenderStore(dbB), info,
        { userId: bob.stack.userId, deviceId: bob.phone.deviceId, identityPublicKey: bob.phone.identityKey, identityPrivateKey: bobPriv },
        { userId: alice.stack.userId, deviceId: alice.phone.deviceId, identityPublicKey: alice.phone.identityKey },
      );
      await aliceSealed.ensureRegistered();
      await bobSealed.ensureRegistered();
      await bobSealed.setPolicy("contacts");

      const G1 = "aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa";
      const aliceGroups = new MemoryGroupStore();
      await aliceGroups.upsertGroup({
        id: G1, title: "Shared", createdByUserId: alice.stack.userId, createdAt: 1,
        membershipEpoch: 1, encryptedMetadata: null, myRole: "member",
        lastMessagePreview: "", lastMessageAt: 0, unreadCount: 0,
      });
      await aliceGroups.upsertMember({
        groupId: G1, userId: alice.stack.userId, username: alice.acct.username,
        role: "member", joinedAt: 1, leftAt: null, authState: "member",
      });
      await aliceGroups.upsertMember({
        groupId: G1, userId: bob.stack.userId, username: bob.acct.username,
        role: "member", joinedAt: 1, leftAt: null, authState: "member",
      });

      const aliceGsk = new GroupSenderKeyService({
        store: new MemorySenderKeyStore(),
        groupStore: aliceGroups,
        groupsApi: {} as GroupsApi,
        localUserId: alice.stack.userId,
        localDeviceId: alice.phone.deviceId,
        distribute: async () => undefined,
        listMemberDevices: async () => [],
      });
      aliceGsk.setSealedSender(aliceSealed, async () => []);

      // Before group dk exchange, Alice cannot send sealed to contacts-only Bob.
      await expect(
        aliceSealed.sendSealedMessageOrThrow({
          recipientUserId: bob.stack.userId,
          recipientDeviceId: bob.phone.deviceId,
          messageType: 3,
          ciphertextBase64: bytesToBase64(new TextEncoder().encode("before-group-dk")),
        }),
      ).rejects.toBeInstanceOf(PeerSealedDeliveryPendingError);

      // Bob emits peer_delivery_key in E2EE group control traffic; Alice ingests it.
      const bobDk = await bobSealed.getOwnDeliveryKeyBase64();
      const wire = serializePeerDeliveryKey({
        groupId: G1,
        userId: bob.stack.userId,
        deviceId: bob.phone.deviceId,
        keyBase64: bobDk,
        updatedAt: Date.now(),
      });
      const outcome = await aliceGsk.ingestControlPlaintextDetailed(wire, {
        senderUserId: bob.stack.userId,
        senderDeviceId: bob.phone.deviceId,
        channel: "group",
        groupId: G1,
      });
      expect(outcome).toEqual({ consumed: true, kind: "peer_delivery_key", accepted: true });

      // Now Alice sends 1:1 to Bob strictly sealed — ZERO identified envelopes ever.
      const sendSpy = vi.spyOn(alice.stack.messagesApi, "send");
      await aliceSealed.sendSealedMessageOrThrow({
        recipientUserId: bob.stack.userId,
        recipientDeviceId: bob.phone.deviceId,
        messageType: 3,
        ciphertextBase64: bytesToBase64(new TextEncoder().encode("sealed-via-group-dk")),
      });
      expect(sendSpy).toHaveBeenCalledTimes(0);

      const bobInbox = await bob.stack.messagesApi.getPending(20);
      expect(bobInbox).toHaveLength(1);
      expect(bobInbox[0].sealed).toBe(true);
      expect(bobInbox[0].senderUserId).toBeNull();
    } finally {
      await dbA.close();
      await dbB.close();
    }
  });
});

describe("Live message requests from shared-group non-contacts (live server E2E)", () => {
  it.each(["pending", "accepted"] as const)(
    "notifies when SyncService pulls a DM from a co-member of a %s group",
    async (inviteState) => {
      const suffix = crypto.randomUUID().slice(0, 8);
      const alice = await createClientStack("lr-a-" + suffix);
      const bob = await createClientStack("lr-b-" + suffix);

      const group = await alice.groupsApi.create({ memberUserIds: [bob.userId] });
      await alice.groupSyncService.syncGroup(group.id, group);
      await bob.syncService.syncGroups();
      await pumpAll([alice, bob]);

      expect(await bob.groupStore.listActiveGroupIdsForMember(alice.userId)).toContain(group.id);
      expect(await bob.groupStore.listActiveGroupIdsForMember(bob.userId)).toContain(group.id);
      await bob.groupStore.setGroupInviteState!(group.id, inviteState);
      await pumpAll([alice, bob]);

      expect(await bob.syncService.listMessageRequests()).toEqual([]);
      expect(await bob.conversationStore.getByPeer(alice.userId)).toBeNull();

      const snapshots: Promise<QuarantinedEnvelope[]>[] = [];
      const unsubscribe = bob.syncService.onMessageRequestsChanged(() => {
        snapshots.push(bob.syncService.listMessageRequests());
      });
      try {
        const text = "shared group dm " + crypto.randomUUID();
        const aliceChat = await ensureConversation({
          conversationStore: alice.conversationStore,
          peerUserId: bob.userId,
          peerUsername: bob.username,
          peerDeviceId: bob.deviceId,
        });
        await alice.syncService.sendOutgoing(aliceChat.id, text);
        await bob.syncService.pullPending();

        const events = await Promise.all(snapshots);
        expect(events.length).toBeGreaterThan(0);
        expect(events[0]).toHaveLength(1);
        expect(events[0]![0]).toMatchObject({
          senderUserId: alice.userId,
          kind: "message_request",
          status: "pending",
          messageType: PREDECRYPTED_QUARANTINE_MESSAGE_TYPE,
        });

        const pending = await bob.syncService.listMessageRequests();
        expect(pending).toHaveLength(1);
        expect(await bob.conversationStore.getByPeer(alice.userId)).toBeNull();

        await bob.syncService.pullPending();
        expect(await bob.syncService.listMessageRequests()).toHaveLength(1);

        const accepted = await bob.syncService.acceptMessageRequest(pending[0]!.id);
        const messages = await bob.messageStore.listByConversation(accepted.id, 100);
        expect(messages.map((m) => m.plaintext)).toEqual([text]);
        expect(await bob.syncService.listMessageRequests()).toEqual([]);
      } finally {
        unsubscribe();
      }
    },
    180_000,
  );
});
