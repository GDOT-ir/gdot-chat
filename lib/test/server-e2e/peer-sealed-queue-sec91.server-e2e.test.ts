/**
 * SEC-91: Live server E2E test confirming a sealed-capable 1:1 chat NEVER delivers an
 * identified envelope when the cached peer delivery key becomes stale (401), holds the
 * message durably in SQLite 'waiting_for_peer_key', and delivers strictly sealed once
 * the peer's rotated delivery key arrives.
 */
import { describe, expect, it } from "vitest";
import { SealedSenderApi } from "@/lib/api/sealed-sender-api";
import { base64ToBytes, bytesToBase64 } from "@/lib/crypto/encoding";
import { generateDeliveryAccessKey, hashDeliveryAccessKey } from "@/lib/crypto/sealed-sender";
import { ConversationStore } from "@/lib/db/conversation-store";
import { MessageStore } from "@/lib/db/message-store";
import { MigrationRunner } from "@/lib/db/migration-runner";
import { OutboxStore } from "@/lib/db/outbox-store";
import { SqlSealedSenderStore } from "@/lib/db/sealed-sender-store";
import { SealedSenderService } from "@/lib/session/sealed-sender-service";
import { SyncOutgoingSender } from "@/lib/session/sync/outgoing-sender";
import { SqliteCliDatabase } from "@/lib/test/sqlite-cli-database";
import { newMikUser } from "./mik-phone";
import type { SignalService } from "@/lib/crypto/signal-service";

type OutgoingSenderHost = ConstructorParameters<typeof SyncOutgoingSender>[0];

const API_BASE = (process.env.EXPO_PUBLIC_API_URL || "http://127.0.0.1:5066/v1").replace(/\/v1\/?$/, "");

async function fetchServerInfo() {
  const res = await fetch(API_BASE + "/v1/server/info", { headers: { "X-Gdot-Client": "1.0.0" } });
  expect(res.status).toBe(200);
  return (await res.json()) as { serverId: string; sealedSender: boolean; senderCertPublicKey: string | null };
}

describe("SEC-91 1:1 sealed send queue (live server E2E)", () => {
  it("never sends identified on stale peer delivery key (401) and delivers sealed after key refresh", async () => {
    const info = await fetchServerInfo();
    expect(info.sealedSender).toBe(true);
    expect(info.senderCertPublicKey).toBeTruthy();

    const alice = await newMikUser("sec91_alice");
    const bob = await newMikUser("sec91_bob");
    const db = new SqliteCliDatabase();
    await db.open();
    await new MigrationRunner().runMigrations(db);
    try {
      const alicePriv = (await alice.phone.cryptoKeyStore.getIdentityPrivateKey())!;
      const bobPriv = (await bob.phone.cryptoKeyStore.getIdentityPrivateKey())!;

      const aliceSealedStore = new SqlSealedSenderStore(db);
      const bobSealedStore = new SqlSealedSenderStore(db);
      const aliceSealed = new SealedSenderService({
        api: new SealedSenderApi(alice.stack.apiClient),
        store: aliceSealedStore,
        getServerConfig: () => ({ serverId: info.serverId, senderCertPublicKey: info.senderCertPublicKey }),
        getLocalIdentity: async () => ({
          userId: alice.stack.userId,
          deviceId: alice.phone.deviceId,
          identityPublicKey: alice.phone.identityKey,
          identityPrivateKey: alicePriv,
        }),
        lookupVerifiedDevice: async (u, d) =>
          u === bob.stack.userId && d === bob.phone.deviceId
            ? { active: true, identityKey: bob.phone.identityKey }
            : null,
      });
      const bobSealed = new SealedSenderService({
        api: new SealedSenderApi(bob.stack.apiClient),
        store: bobSealedStore,
        getServerConfig: () => ({ serverId: info.serverId, senderCertPublicKey: info.senderCertPublicKey }),
        getLocalIdentity: async () => ({
          userId: bob.stack.userId,
          deviceId: bob.phone.deviceId,
          identityPublicKey: bob.phone.identityKey,
          identityPrivateKey: bobPriv,
        }),
        lookupVerifiedDevice: async (u, d) =>
          u === alice.stack.userId && d === alice.phone.deviceId
            ? { active: true, identityKey: alice.phone.identityKey }
            : null,
      });

      await aliceSealed.ensureRegistered();
      await bobSealed.ensureRegistered();

      // Alice learns Bob's initial key, then Bob rotates his key so Alice's cached key is stale.
      const oldBobKey = await bobSealed.getOwnDeliveryKeyBase64();
      await aliceSealed.rememberPeerDeliveryKey(bob.phone.deviceId, oldBobKey);
      const bobApi = new SealedSenderApi(bob.stack.apiClient);
      const rotatedBobKey = bytesToBase64(generateDeliveryAccessKey());
      await bobApi.updateDeliveryAccess({
        deliveryAccessKeyHashBase64: bytesToBase64(hashDeliveryAccessKey(base64ToBytes(rotatedBobKey))),
        allowUnidentifiedFromAnyone: false,
        sealedSenderSupported: true,
      });
      expect(rotatedBobKey).not.toBe(oldBobKey);

      const convStore = new ConversationStore(db);
      const messageStore = new MessageStore(db);
      const outboxStore = new OutboxStore(db);
      const convId = "11111111-1111-4111-8111-111111111191";
      await convStore.upsert({
        id: convId,
        peerUserId: bob.stack.userId,
        peerUsername: bob.acct.username,
        peerDeviceId: bob.phone.deviceId,
        lastMessagePreview: "",
        lastMessageAt: 0,
        unreadCount: 0,
      });

      const outgoing = new SyncOutgoingSender({
        messagesApi: alice.stack.messagesApi,
        signalService: {
          encryptOutgoing: async (recipientUserId: string, recipientDeviceId: string, plaintext: string) => ({
            recipientUserId,
            recipientDeviceId,
            messageType: 3,
            ciphertextBase64: bytesToBase64(new TextEncoder().encode(plaintext)),
          }),
        } as unknown as SignalService,
        messageStore,
        conversationStore: convStore,
        identityStore: {
          getLocalIdentity: async () => ({
            userId: alice.stack.userId,
            deviceId: alice.phone.deviceId,
            username: alice.acct.username,
            registrationId: alice.phone.registrationId,
            identityKeyPublic: alice.phone.identityKey,
          }),
        },
        outboxStore,
        deviceDirectory: null,
        getGroupSenderKeyService: () => null,
        getDisappearing: () => null,
        getSealedSender: () => aliceSealed,
        clock: () => Date.now(),
        incOutboundInFlight: () => undefined,
        decOutboundInFlight: () => undefined,
      } as unknown as OutgoingSenderHost);

      // Alice sends while holding Bob's stale key -> server rejects with 401 -> MUST queue, NOT send identified.
      const p = await outgoing.prepareOutgoingText(convId, "queued-during-key-mismatch");
      await outgoing.deliverOutgoingText(p);

      const duringWindow = await bob.stack.messagesApi.getPending(20);
      expect(duringWindow).toHaveLength(0);
      const queued = await outboxStore.listWaitingForPeerKey(convId, Date.now());
      expect(queued).toHaveLength(1);
      expect(queued[0].plaintext).toBe("queued-during-key-mismatch");

      // Bob shares his rotated key -> Alice stores it and flushes strictly sealed.
      await aliceSealed.rememberPeerDeliveryKey(bob.phone.deviceId, rotatedBobKey);
      const flushRes = await outgoing.flushWaitingForPeerKey(convId, bob.phone.deviceId);
      expect(flushRes.flushed).toBe(1);
      expect(flushRes.waiting).toBe(0);

      const afterRefresh = await bob.stack.messagesApi.getPending(20);
      expect(afterRefresh).toHaveLength(1);
      expect(afterRefresh[0].sealed).toBe(true);
      expect(afterRefresh[0].messageType).toBe(0);
      expect(afterRefresh[0].senderUserId).toBeNull();
      expect(afterRefresh[0].senderDeviceId).toBeNull();

      // Bob unseals and authenticates Alice as the real sender.
      const opened = await bobSealed.unsealInboundEnvelope(afterRefresh[0]);
      expect(opened.envelope.senderUserId).toBe(alice.stack.userId);
      expect(opened.envelope.senderDeviceId).toBe(alice.phone.deviceId);
      expect((await messageStore.getByClientId(p.clientId))?.status).toBe("sent");
    } finally {
      await db.close();
    }
  });

  it("contacts-only peer: Alice waits with 0 identified envelopes until Bob replies carrying dk, then flushes sealed", async () => {
    const { dispatchPlaintext } = await import("@/lib/session/inbound/dispatch");
    const info = await fetchServerInfo();
    expect(info.sealedSender).toBe(true);

    const alice = await newMikUser("sec91dk_alice");
    const bob = await newMikUser("sec91dk_bob");
    const db = new SqliteCliDatabase();
    await db.open();
    await new MigrationRunner().runMigrations(db);
    try {
      const alicePriv = (await alice.phone.cryptoKeyStore.getIdentityPrivateKey())!;
      const bobPriv = (await bob.phone.cryptoKeyStore.getIdentityPrivateKey())!;

      const aliceSealed = new SealedSenderService({
        api: new SealedSenderApi(alice.stack.apiClient),
        store: new SqlSealedSenderStore(db),
        getServerConfig: () => ({ serverId: info.serverId, senderCertPublicKey: info.senderCertPublicKey }),
        getLocalIdentity: async () => ({
          userId: alice.stack.userId,
          deviceId: alice.phone.deviceId,
          identityPublicKey: alice.phone.identityKey,
          identityPrivateKey: alicePriv,
        }),
        lookupVerifiedDevice: async (u, d) =>
          u === bob.stack.userId && d === bob.phone.deviceId
            ? { active: true, identityKey: bob.phone.identityKey }
            : null,
      });
      const bobSealed = new SealedSenderService({
        api: new SealedSenderApi(bob.stack.apiClient),
        store: new SqlSealedSenderStore(db),
        getServerConfig: () => ({ serverId: info.serverId, senderCertPublicKey: info.senderCertPublicKey }),
        getLocalIdentity: async () => ({
          userId: bob.stack.userId,
          deviceId: bob.phone.deviceId,
          identityPublicKey: bob.phone.identityKey,
          identityPrivateKey: bobPriv,
        }),
        lookupVerifiedDevice: async (u, d) =>
          u === alice.stack.userId && d === alice.phone.deviceId
            ? { active: true, identityKey: alice.phone.identityKey }
            : null,
      });

      await aliceSealed.ensureRegistered();
      await bobSealed.ensureRegistered();
      // Ensure Bob is strictly contacts-only (allowUnidentifiedFromAnyone = false).
      await bobSealed.setPolicy("contacts");

      const convStore = new ConversationStore(db);
      const messageStore = new MessageStore(db);
      const outboxStore = new OutboxStore(db);
      const convId = "11111111-1111-4111-8111-111111111192";
      const conv = {
        id: convId,
        peerUserId: bob.stack.userId,
        peerUsername: bob.acct.username,
        peerDeviceId: bob.phone.deviceId,
        lastMessagePreview: "",
        lastMessageAt: 0,
        unreadCount: 0,
      };
      await convStore.upsert(conv);

      const outgoing = new SyncOutgoingSender({
        messagesApi: alice.stack.messagesApi,
        signalService: {
          encryptOutgoing: async (recipientUserId: string, recipientDeviceId: string, plaintext: string) => ({
            recipientUserId,
            recipientDeviceId,
            messageType: 3,
            ciphertextBase64: bytesToBase64(new TextEncoder().encode(plaintext)),
          }),
        } as unknown as SignalService,
        messageStore,
        conversationStore: convStore,
        identityStore: {
          getLocalIdentity: async () => ({
            userId: alice.stack.userId,
            deviceId: alice.phone.deviceId,
            username: alice.acct.username,
            registrationId: alice.phone.registrationId,
            identityKeyPublic: alice.phone.identityKey,
          }),
        },
        outboxStore,
        deviceDirectory: null,
        getGroupSenderKeyService: () => null,
        getDisappearing: () => null,
        getSealedSender: () => aliceSealed,
        clock: () => Date.now(),
        incOutboundInFlight: () => undefined,
        decOutboundInFlight: () => undefined,
      } as unknown as OutgoingSenderHost);

      let flushPromise: Promise<{ flushed: number; waiting: number }> | null = null;
      aliceSealed.setOnPeerDeliveryKeyAvailable((deviceId) => {
        outgoing.resetPeerSealedBackoff(deviceId);
        flushPromise = outgoing.flushWaitingForPeerKey(convId, deviceId);
      });

      // 1. Alice sends first message without Bob's dk -> MUST wait with 0 identified envelopes!
      const p = await outgoing.prepareOutgoingText(convId, "waiting-for-bob-reply-dk");
      await outgoing.deliverOutgoingText(p);
      expect(await bob.stack.messagesApi.getPending(20)).toHaveLength(0);
      expect((await messageStore.getByClientId(p.clientId))?.status).toBe("waiting_for_peer_key");

      // 2. Bob replies carrying his dk + dkt -> Alice decrypts/dispatches authenticated payload.
      const bobDk = await bobSealed.getOwnDeliveryKeyBase64();
      const rt = {
        deps: {
          sealedSender: aliceSealed,
          messagesApi: { ack: async () => undefined },
          messageStore,
          conversationStore: convStore,
          attemptStore: { clear: async () => undefined },
        },
        clock: () => Date.now(),
        emitMessageRequestsChanged: () => undefined,
        scheduleBackgroundSend: () => undefined,
      } as unknown as Parameters<typeof dispatchPlaintext>[0];
      await dispatchPlaintext(
        rt,
        {
          id: "bob-reply-1",
          senderUserId: bob.stack.userId,
          senderDeviceId: bob.phone.deviceId,
          messageType: 3,
          ciphertextBase64: "",
          createdAt: new Date().toISOString(),
        },
        conv,
        JSON.stringify({ v: 1, t: "text", body: "hey alice", cid: "bob-c1", dk: bobDk, dkt: Date.now() }),
      );

      // 3. Key arrival triggered automatic sealed flush -> Bob receives strictly sealed!
      expect(flushPromise).not.toBeNull();
      const flushed = await flushPromise!;
      expect(flushed).toEqual({ flushed: 1, waiting: 0 });
      const bobInbox = await bob.stack.messagesApi.getPending(20);
      expect(bobInbox).toHaveLength(1);
      expect(bobInbox[0].sealed).toBe(true);
      expect(bobInbox[0].messageType).toBe(0);
      expect(bobInbox[0].senderUserId).toBeNull();
      expect(bobInbox[0].senderDeviceId).toBeNull();
      expect((await messageStore.getByClientId(p.clientId))?.status).toBe("sent");
    } finally {
      await db.close();
    }
  });
});
