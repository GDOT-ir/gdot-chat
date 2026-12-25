import { describe, expect, it, vi } from "vitest";

import { bytesToBase64, bytesToBase64Url } from "@/lib/crypto/encoding";
import { MemoryEnvelopeAttemptStore, MemorySessionResetCooldownStore } from "@/lib/db/envelope-attempt-store";
import { MemoryEnvelopeQuarantineStore } from "@/lib/db/envelope-quarantine-store";
import {
  MEDIA_ALGORITHM,
  serializeMediaPayload,
  serializeReactionPayload,
  serializeReceiptPayload,
  serializeTextPayload,
  serializeTimerPayload,
} from "@/lib/protocol/payload";
import { MemoryConversationStore, MemoryMessageStore, MemoryReactionStore } from "@/lib/test/memory-stores";

import { InboundEnvelopeProcessor } from "./inbound-envelope-processor";

function makeHarness(plaintext: string) {
  const peerUserId = crypto.randomUUID();
  const peerDeviceId = crypto.randomUUID();
  const convId = crypto.randomUUID();
  const groupId = crypto.randomUUID();
  const messageStore = new MemoryMessageStore();
  const conversationStore = new MemoryConversationStore();
  const notified: { kind: "conversation" | "group"; id: string }[] = [];
  const acked: string[] = [];

  const processor = new InboundEnvelopeProcessor({
    messagesApi: { ack: async (id: string) => void acked.push(id) } as never,
    signalService: {
      decryptIncoming: async () => plaintext,
      getIdentityTrust: async () => ({ keyChanged: false, verified: true, hasRemote: true }),
    } as never,
    decryptGroupCiphertext: async () => ({ text: plaintext }),
    messageStore,
    conversationStore,
    reactionStore: new MemoryReactionStore(),
    quarantineStore: new MemoryEnvelopeQuarantineStore(),
    attemptStore: new MemoryEnvelopeAttemptStore(),
    sessionResetApi: { request: async () => undefined } as never,
    sessionResetCooldown: new MemorySessionResetCooldownStore(),
    mediaTransfer: {
      ingestIncomingMedia: async (params: {
        conversation: { id: string };
        payload: { clientMessageId: string; attachmentId: string; kind: string };
        serverEnvelopeId: string;
        senderDeviceId: string;
        senderUserId?: string;
        createdAt: number;
        messageType: 2 | 3 | 4;
      }) => {
        if (await messageStore.getByServerEnvelopeId(params.serverEnvelopeId)) return;
        await messageStore.insert({
          id: crypto.randomUUID(),
          clientId: params.payload.clientMessageId,
          conversationId: params.conversation.id,
          direction: "incoming",
          kind: "image",
          plaintext: "",
          status: "delivered",
          senderDeviceId: params.senderDeviceId,
          senderUserId: params.senderUserId,
          serverEnvelopeId: params.serverEnvelopeId,
          attachmentId: params.payload.attachmentId,
          createdAt: params.createdAt,
        });
      },
      downloadAttachment: vi.fn(),
    } as never,
    isDbReady: () => true,
    onIncomingMessage: (target) => {
      notified.push(target);
    },
  });

  const seedDirect = async () => {
    await conversationStore.upsert({
      id: convId,
      peerUserId,
      peerUsername: "alice",
      peerDeviceId,
      lastMessagePreview: "",
      lastMessageAt: 0,
      unreadCount: 0,
    });
  };

  return { processor, peerUserId, peerDeviceId, convId, groupId, messageStore, notified, acked, seedDirect };
}

describe("InboundEnvelopeProcessor notification hooks (FEAT-26 follow-up)", () => {
  it("notifies on a new 1:1 text message and skips duplicate re-delivery", async () => {
    const payload = serializeTextPayload("hello", crypto.randomUUID());
    const h = makeHarness(payload);
    await h.seedDirect();
    const env = {
      id: crypto.randomUUID(),
      senderUserId: h.peerUserId,
      senderDeviceId: h.peerDeviceId,
      messageType: 2,
      ciphertextBase64: bytesToBase64(new Uint8Array([1, 2, 3])),
      createdAt: new Date().toISOString(),
    };

    await h.processor.processEnvelope(env);
    await h.processor.processEnvelope(env);
    expect(h.notified).toEqual([{ kind: "conversation", id: h.convId }]);
    expect(h.messageStore.messages.size).toBe(1);
  });

  it("notifies on legacy text once and deduplicates by serverEnvelopeId on ack retry", async () => {
    const h = makeHarness("legacy plain text");
    await h.seedDirect();
    const env = {
      id: crypto.randomUUID(),
      senderUserId: h.peerUserId,
      senderDeviceId: h.peerDeviceId,
      messageType: 2,
      ciphertextBase64: bytesToBase64(new Uint8Array([1, 2, 3])),
      createdAt: new Date().toISOString(),
    };

    await h.processor.processEnvelope(env);
    await h.processor.processEnvelope(env);
    expect(h.notified).toEqual([{ kind: "conversation", id: h.convId }]);
    expect(h.messageStore.messages.size).toBe(1);
  });

  it("notifies on new group text message with group target", async () => {
    const h = makeHarness(serializeTextPayload("group hi", crypto.randomUUID()));
    await h.processor.processEnvelope({
      id: crypto.randomUUID(),
      senderUserId: h.peerUserId,
      senderDeviceId: h.peerDeviceId,
      groupId: h.groupId,
      messageType: 4,
      ciphertextBase64: bytesToBase64(new Uint8Array([9])),
      createdAt: new Date().toISOString(),
    });
    expect(h.notified).toEqual([{ kind: "group", id: h.groupId }]);
  });

  it("notifies once on new 1:1 and group media and skips duplicate re-delivery", async () => {
    const mediaJson = serializeMediaPayload({
      v: 1,
      t: "media",
      clientMessageId: crypto.randomUUID(),
      attachmentId: crypto.randomUUID(),
      kind: "image",
      algorithm: MEDIA_ALGORITHM,
      size: 1024,
      chunkSize: 512,
      chunkCount: 2,
      mimeType: "image/jpeg",
      key: bytesToBase64Url(new Uint8Array(32).fill(1)),
      noncePrefix: bytesToBase64Url(new Uint8Array(8).fill(2)),
    });

    const direct = makeHarness(mediaJson);
    await direct.seedDirect();
    const directEnv = {
      id: crypto.randomUUID(),
      senderUserId: direct.peerUserId,
      senderDeviceId: direct.peerDeviceId,
      messageType: 2,
      ciphertextBase64: bytesToBase64(new Uint8Array([1])),
      createdAt: new Date().toISOString(),
    };
    await direct.processor.processEnvelope(directEnv);
    await direct.processor.processEnvelope(directEnv);
    expect(direct.notified).toEqual([{ kind: "conversation", id: direct.convId }]);

    const group = makeHarness(mediaJson);
    await group.processor.processEnvelope({
      id: crypto.randomUUID(),
      senderUserId: group.peerUserId,
      senderDeviceId: group.peerDeviceId,
      groupId: group.groupId,
      messageType: 4,
      ciphertextBase64: bytesToBase64(new Uint8Array([1])),
      createdAt: new Date().toISOString(),
    });
    expect(group.notified).toEqual([{ kind: "group", id: group.groupId }]);
  });

  it("never notifies on receipts, reactions, timers, or unknown control messages", async () => {
    const silentPayloads = [
      serializeReceiptPayload([crypto.randomUUID()], { kind: "read" }),
      serializeReactionPayload({
        op: "add",
        targetServerEnvelopeId: crypto.randomUUID(),
        emoji: "👍",
      }),
      serializeTimerPayload({ ttlSec: 60, rev: 1, dev: crypto.randomUUID() }),
      JSON.stringify({ type: "gdot.typing", active: true }),
    ];

    for (const payload of silentPayloads) {
      const h = makeHarness(payload);
      await h.seedDirect();
      await h.processor.processEnvelope({
        id: crypto.randomUUID(),
        senderUserId: h.peerUserId,
        senderDeviceId: h.peerDeviceId,
        messageType: 2,
        ciphertextBase64: bytesToBase64(new Uint8Array([1])),
        createdAt: new Date().toISOString(),
      });
      expect(h.notified).toEqual([]);
    }
  });
});
