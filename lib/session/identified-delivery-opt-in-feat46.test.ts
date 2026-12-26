/**
 * FEAT-46 (Option A) unit + SQLite integration tests:
 *  - Migration 044 adds allow_identified_delivery DEFAULT 0 on conversations.
 *  - Default false keeps unsupported peers strictly sealed-only (queues waiting_for_peer_key,
 *    0 identified sends).
 *  - Explicit per-chat opt-in (setAllowIdentifiedDelivery(id, true)) persists in SQLCipher,
 *    allows identified delivery ONLY for reason === "unsupported", and immediately drains
 *    queued waiting_for_peer_key messages.
 *  - Disabling reverts to strictly sealed-only.
 *  - Normal ConversationStore.upsert preserves the opt-in flag.
 *  - SEC-93 control sends (SealedControlSender) NEVER use allowIdentifiedDelivery even when
 *    a peer is unsupported.
 */
import { describe, expect, it, vi } from "vitest";

import type { MessagesApi } from "@/lib/api/messages-api";
import type { SignalService } from "@/lib/crypto/signal-service";
import { bytesToBase64 } from "@/lib/crypto/encoding";
import { ConversationStore } from "@/lib/db/conversation-store";
import { MessageStore } from "@/lib/db/message-store";
import { MigrationRunner } from "@/lib/db/migration-runner";
import { OutboxStore } from "@/lib/db/outbox-store";
import {
  MemorySealedControlOutboxStore,
  SealedControlSender,
} from "@/lib/session/sealed-sender/control-send";
import {
  PeerSealedDeliveryPendingError,
  type SealedSenderService,
} from "@/lib/session/sealed-sender-service";
import { SyncOutgoingSender } from "@/lib/session/sync/outgoing-sender";
import { sendOneToOneMessage } from "@/lib/session/sync/sealed-delivery-queue";
import { SqliteCliDatabase } from "@/lib/test/sqlite-cli-database";

type OutgoingHost = ConstructorParameters<typeof SyncOutgoingSender>[0];

function makeFakeSignal(peerUserId: string, peerDeviceId: string): SignalService {
  return {
    encryptOutgoing: async (_u: string, _d: string, plaintext: string) => ({
      recipientUserId: peerUserId,
      recipientDeviceId: peerDeviceId,
      messageType: 3,
      ciphertextBase64: bytesToBase64(new TextEncoder().encode(plaintext)),
    }),
  } as unknown as SignalService;
}

describe("FEAT-46 (Option A): per-chat allow_identified_delivery", () => {
  it("migration 044 defaults to false, persists toggle, survives upsert, and drains waiting queue on opt-in", async () => {
    const db = new SqliteCliDatabase();
    await db.open();
    try {
      await new MigrationRunner().runMigrations(db);
      const convStore = new ConversationStore(db);
      const msgStore = new MessageStore(db);
      const outboxStore = new OutboxStore(db);

      const convId = "conv-feat46-1";
      const peerUserId = "peer-feat46-u1";
      const peerDeviceId = "peer-feat46-d1";
      await convStore.upsert({
        id: convId,
        peerUserId,
        peerUsername: "bob_legacy",
        peerDeviceId,
        lastMessagePreview: "",
        lastMessageAt: 1000,
        unreadCount: 0,
      });

      const initial = await convStore.getById(convId);
      expect(initial?.allowIdentifiedDelivery).toBe(false);

      const identifiedSent: { recipientDeviceId: string; ciphertextBase64: string }[] = [];
      const messagesApi = {
        send: vi.fn(async (req: { recipientDeviceId: string; ciphertextBase64: string }) => {
          identifiedSent.push(req);
          return { envelopeId: "env-" + identifiedSent.length };
        }),
      } as unknown as MessagesApi;

      const sealed = {
        isConfigured: () => true,
        sendSealedMessageOrThrow: vi.fn(async () => {
          throw new PeerSealedDeliveryPendingError("unsupported", peerUserId, peerDeviceId);
        }),
        refreshUserCapabilities: vi.fn(async () =>
          new Map([[peerDeviceId, { deviceId: peerDeviceId, sealedSenderSupported: false, allowUnidentifiedFromAnyone: false }]]),
        ),
        getPeerDeliveryKey: vi.fn(async () => null),
        getOwnDeliveryKey: vi.fn(async () => null),
        getOwnDeliveryKeyBase64: vi.fn(async () => null),
      } as unknown as SealedSenderService;

      let now = 2000;
      const sender = new SyncOutgoingSender({
        messagesApi,
        signalService: makeFakeSignal(peerUserId, peerDeviceId),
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
        clock: () => now,
        incOutboundInFlight: () => {},
        decOutboundInFlight: () => {},
        refreshUnread: async () => {},
        textPlaintext: (t: string) => t,
        groupTextPlaintext: (t: string) => t,
        recordSentPeerMessage: () => {},
        onMessageSent: () => {},
        onMessagesChanged: () => {},
      } as unknown as OutgoingHost);

      // 1. Default false: banner flag is true, send queues waiting_for_peer_key, ZERO identified sends.
      expect(await sender.needsIdentifiedDeliveryOptIn(convId)).toBe(true);
      const p1 = await sender.prepareOutgoingText(convId, "Hello legacy peer");
      await sender.deliverOutgoingText(p1);
      expect((await msgStore.getByClientId(p1.clientId))?.status).toBe("waiting_for_peer_key");
      expect(identifiedSent.length).toBe(0);

      // 2. Enabling opt-in persists in SQLCipher, clears banner flag, and drains queued message immediately.
      const drained = await sender.setAllowIdentifiedDelivery(convId, true);
      expect(drained.flushed).toBe(1);
      expect(drained.waiting).toBe(0);
      expect(identifiedSent.length).toBe(1);
      expect((await convStore.getById(convId))?.allowIdentifiedDelivery).toBe(true);
      expect(await sender.needsIdentifiedDeliveryOptIn(convId)).toBe(false);

      // 3. Normal upsert preserves allowIdentifiedDelivery = true.
      await convStore.upsert({
        id: convId,
        peerUserId,
        peerUsername: "bob_legacy_renamed",
        peerDeviceId,
        lastMessagePreview: "updated",
        lastMessageAt: 3000,
        unreadCount: 1,
      });
      expect((await convStore.getById(convId))?.allowIdentifiedDelivery).toBe(true);

      // 4. Subsequent send goes identified directly while opted in.
      now = 4000;
      const p2 = await sender.prepareOutgoingText(convId, "Second message");
      await sender.deliverOutgoingText(p2);
      expect((await msgStore.getByClientId(p2.clientId))?.status).toBe("sent");
      expect(identifiedSent.length).toBe(2);

      // 5. Turning opt-in back off restores strict sealed-only.
      await sender.setAllowIdentifiedDelivery(convId, false);
      expect((await convStore.getById(convId))?.allowIdentifiedDelivery).toBe(false);
      expect(await sender.needsIdentifiedDeliveryOptIn(convId)).toBe(true);
      now = 5000;
      const p3 = await sender.prepareOutgoingText(convId, "Third blocked");
      await sender.deliverOutgoingText(p3);
      expect((await msgStore.getByClientId(p3.clientId))?.status).toBe("waiting_for_peer_key");
      expect(identifiedSent.length).toBe(2);
    } finally {
      await db.close();
    }
  });

  it("never falls back on missing_key_closed or network_error even with allowIdentifiedDelivery=true", async () => {
    const messagesApi = { send: vi.fn(async () => ({ envelopeId: "nope" })) } as unknown as MessagesApi;
    for (const reason of ["missing_key_closed", "network_error", "key_rejected"] as const) {
      const sealed = {
        isConfigured: () => true,
        sendSealedMessageOrThrow: vi.fn(async () => {
          throw new PeerSealedDeliveryPendingError(reason, "u", "d");
        }),
      } as unknown as SealedSenderService;
      await expect(
        sendOneToOneMessage({
          sealed,
          messagesApi,
          recipientUserId: "u",
          recipientDeviceId: "d",
          messageType: 3,
          ciphertextBase64: "AAAA",
          allowIdentifiedDelivery: true,
        }),
      ).rejects.toBeInstanceOf(PeerSealedDeliveryPendingError);
    }
    expect(messagesApi.send).not.toHaveBeenCalled();
  });

  it("SEC-93 SealedControlSender stays strictly sealed even when peer is unsupported", async () => {
    const messagesApi = { send: vi.fn(async () => ({ envelopeId: "nope" })) } as unknown as MessagesApi;
    const sealed = {
      isConfigured: () => true,
      sendSealedMessageOrThrow: vi.fn(async () => {
        throw new PeerSealedDeliveryPendingError("unsupported", "u", "d");
      }),
    } as unknown as SealedSenderService;
    const outbox = new MemorySealedControlOutboxStore();
    const ctrl = new SealedControlSender({
      store: outbox,
      messagesApi,
      clock: () => 1000,
    });
    ctrl.setSealedSender(sealed);
    const res = await ctrl.send({
      kind: "contact_trust",
      recipientUserId: "u",
      recipientDeviceId: "d",
      messageType: 3,
      ciphertextBase64: "BBBB",
    });
    expect(res.queued).toBe(true);
    expect(messagesApi.send).not.toHaveBeenCalled();
  });
});
