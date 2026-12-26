/**
 * FEAT-46 (Option A) live server E2E test (isolated fixtures):
 *   - Bob's device explicitly advertises sealedSenderSupported = false.
 *   - Alice sends while allowIdentifiedDelivery = false: message stays queued
 *     (waiting_for_peer_key) and Bob receives ZERO envelopes.
 *   - Alice opts in via setAllowIdentifiedDelivery(convId, true): queued message
 *     drains immediately and Bob receives the identified envelope intact.
 */
import { describe, expect, it } from "vitest";

import { SealedSenderApi } from "@/lib/api/sealed-sender-api";
import type { SignalService } from "@/lib/crypto/signal-service";
import { bytesToBase64 } from "@/lib/crypto/encoding";
import { ConversationStore } from "@/lib/db/conversation-store";
import { MessageStore } from "@/lib/db/message-store";
import { MigrationRunner } from "@/lib/db/migration-runner";
import { OutboxStore } from "@/lib/db/outbox-store";
import { SqlSealedSenderStore } from "@/lib/db/sealed-sender-store";
import { SealedSenderService } from "@/lib/session/sealed-sender-service";
import { SyncOutgoingSender } from "@/lib/session/sync/outgoing-sender";
import { SqliteCliDatabase } from "@/lib/test/sqlite-cli-database";
import { newMikUser } from "./mik-phone";

type OutgoingHost = ConstructorParameters<typeof SyncOutgoingSender>[0];

const API_BASE = (process.env.EXPO_PUBLIC_API_URL || "http://127.0.0.1:5066/v1").replace(/\/v1\/?$/, "");

describe("FEAT-46 (Option A) live server E2E: per-chat identified delivery opt-in", () => {
  it("keeps unsupported peer queued with 0 envelopes until opted in, then drains identified", async () => {
    const infoRes = await fetch(API_BASE + "/v1/server/info", { headers: { "X-Gdot-Client": "1.0.0" } });
    expect(infoRes.status).toBe(200);
    const info = (await infoRes.json()) as { serverId: string; sealedSender: boolean; senderCertPublicKey: string | null };

    const alice = await newMikUser("f46_alice");
    const bob = await newMikUser("f46_bob");
    const aliceSealedApi = new SealedSenderApi(alice.stack.apiClient);
    const bobSealedApi = new SealedSenderApi(bob.stack.apiClient);

    // Bob explicitly advertises no sealed sender support.
    await bobSealedApi.updateDeliveryAccess({
      deliveryAccessKeyHashBase64: null,
      allowUnidentifiedFromAnyone: false,
      sealedSenderSupported: false,
    });

    const db = new SqliteCliDatabase();
    await db.open();
    try {
      await new MigrationRunner().runMigrations(db);
      const convStore = new ConversationStore(db);
      const msgStore = new MessageStore(db);
      const outboxStore = new OutboxStore(db);
      const sealedStore = new SqlSealedSenderStore(db);

      const alicePriv = (await alice.phone.cryptoKeyStore.getIdentityPrivateKey())!;
      const sealed = new SealedSenderService({
        api: aliceSealedApi,
        store: sealedStore,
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
      await sealed.ensureRegistered();

      const convId = "conv-f46-e2e";
      await convStore.upsert({
        id: convId,
        peerUserId: bob.stack.userId,
        peerUsername: bob.acct.username,
        peerDeviceId: bob.phone.deviceId,
        lastMessagePreview: "",
        lastMessageAt: Date.now(),
        unreadCount: 0,
      });

      const fakeSignal = {
        encryptOutgoing: async (_u: string, _d: string, plaintext: string) => ({
          recipientUserId: bob.stack.userId,
          recipientDeviceId: bob.phone.deviceId,
          messageType: 3,
          ciphertextBase64: bytesToBase64(new TextEncoder().encode(plaintext)),
        }),
      } as unknown as SignalService;

      const sender = new SyncOutgoingSender({
        messagesApi: alice.stack.messagesApi,
        signalService: fakeSignal,
        messageStore: msgStore,
        conversationStore: convStore,
        identityStore: { getLocalIdentity: async () => ({ userId: "alice", deviceId: "alice-dev-1" }) } as unknown as OutgoingHost["identityStore"],
        sessionStore: {} as OutgoingHost["sessionStore"],
        outboxStore,
        sendRetry: null,
        deviceDirectory: null,
        getSealedSender: () => sealed,
        getGroupSenderKeyService: () => null,
        getDisappearing: () => null,
        getFirstContactConsentStore: () => null,
        mediaBlobCache: new Map(),
        reuploadMediaBlob: async () => { throw new Error("unused"); },
        clock: () => Date.now(),
        incOutboundInFlight: () => {},
        decOutboundInFlight: () => {},
        refreshUnread: async () => {},
        textPlaintext: (t: string) => t,
        groupTextPlaintext: (t: string) => t,
        recordSentPeerMessage: () => {},
        onMessageSent: () => {},
        onMessagesChanged: () => {},
      } as unknown as OutgoingHost);

      // 1. Default false: blocked, queued, 0 envelopes delivered to Bob.
      expect(await sender.needsIdentifiedDeliveryOptIn(convId)).toBe(true);
      const p1 = await sender.prepareOutgoingText(convId, "secret-feat46-msg");
      await sender.deliverOutgoingText(p1);
      expect((await msgStore.getByClientId(p1.clientId))?.status).toBe("waiting_for_peer_key");
      const pendingBefore = await bob.stack.messagesApi.getPending(20);
      expect(pendingBefore.length).toBe(0);

      // 2. User explicitly enables opt-in -> drains immediately as identified E2EE envelope.
      const drained = await sender.setAllowIdentifiedDelivery(convId, true);
      expect(drained.flushed).toBe(1);
      expect(await sender.needsIdentifiedDeliveryOptIn(convId)).toBe(false);

      const pendingAfter = await bob.stack.messagesApi.getPending(20);
      expect(pendingAfter.length).toBe(1);
      expect(pendingAfter[0].sealed).toBe(false);
      expect(pendingAfter[0].senderUserId).toBe(alice.stack.userId);
      const decoded = new TextDecoder().decode(Buffer.from(pendingAfter[0].ciphertextBase64, "base64"));
      expect(decoded).toContain("secret-feat46-msg");
    } finally {
      await db.close();
    }
  });
});
