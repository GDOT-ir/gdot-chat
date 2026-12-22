import { describe, expect, it, vi } from "vitest";

import { bytesToBase64 } from "@/lib/crypto/encoding";
import { MemoryBlockedSenderStore } from "@/lib/db/blocked-sender-store";
import {
  MemoryEnvelopeAttemptStore,
  MemorySessionResetCooldownStore,
} from "@/lib/db/envelope-attempt-store";
import { MemoryEnvelopeQuarantineStore } from "@/lib/db/envelope-quarantine-store";
import { serializeTextPayload } from "@/lib/protocol/payload";
import {
  MemoryConversationStore,
  MemoryMessageStore,
  MemoryReactionStore,
} from "@/lib/test/memory-stores";

import { InboundEnvelopeProcessor } from "./inbound-envelope-processor";

function makeFixture() {
  let now = 10_000;
  const clock = () => {
    now += 100;
    return now;
  };
  const messageStore = new MemoryMessageStore();
  const conversationStore = new MemoryConversationStore();
  const quarantineStore = new MemoryEnvelopeQuarantineStore();
  const blockedSenderStore = new MemoryBlockedSenderStore();
  const attemptStore = new MemoryEnvelopeAttemptStore();
  const acked: string[] = [];
  const decryptSpy = vi.fn(async (_userId: string, _deviceId: string, _type: 2 | 3, ct: Uint8Array) =>
    new TextDecoder().decode(ct),
  );
  const sendEncryptedSpy = vi.fn(async () => undefined);
  const onMessageRequestsChanged = vi.fn();

  const processor = new InboundEnvelopeProcessor({
    messagesApi: {
      ack: async (id: string) => {
        acked.push(id);
      },
    } as never,
    signalService: {
      decryptIncoming: decryptSpy,
      getIdentityTrust: async () => ({
        keyChanged: false,
        verified: false,
        hasRemote: true,
      }),
    } as never,
    messageStore,
    conversationStore,
    reactionStore: new MemoryReactionStore(),
    quarantineStore,
    blockedSenderStore,
    attemptStore,
    sessionResetApi: { request: async () => undefined } as never,
    sessionResetCooldown: new MemorySessionResetCooldownStore(),
    mediaTransfer: null,
    sendEncrypted: sendEncryptedSpy,
    isDbReady: () => true,
    clock,
    resolveUsername: async (uid) => `user_${uid.slice(0, 6)}`,
    onMessageRequestsChanged,
  });

  return {
    processor,
    messageStore,
    conversationStore,
    quarantineStore,
    blockedSenderStore,
    acked,
    decryptSpy,
    sendEncryptedSpy,
    onMessageRequestsChanged,
  };
}

function makeEnvelope(senderUserId: string, senderDeviceId: string, text: string) {
  const payload = serializeTextPayload(text, `cli-${crypto.randomUUID()}`);
  return {
    id: `env-${crypto.randomUUID()}`,
    senderUserId,
    senderDeviceId,
    messageType: 3 as const,
    ciphertextBase64: bytesToBase64(new TextEncoder().encode(payload)),
    createdAt: new Date().toISOString(),
  };
}

describe("InboundEnvelopeProcessor message requests & blocked senders (N4-13 / FEAT-07)", () => {
  it("quarantines unknown sender without decrypting and emits onMessageRequestsChanged", async () => {
    const f = makeFixture();
    const uid = crypto.randomUUID();
    const dev = crypto.randomUUID();
    const env = makeEnvelope(uid, dev, "hello stranger");

    await f.processor.processEnvelope(env);

    expect(f.decryptSpy).not.toHaveBeenCalled();
    expect(f.sendEncryptedSpy).not.toHaveBeenCalled();
    expect(f.acked).toContain(env.id);
    expect(await f.conversationStore.listAll()).toHaveLength(0);
    const pending = await f.processor.listMessageRequests();
    expect(pending).toHaveLength(1);
    expect(pending[0]!.senderUserId).toBe(uid);
    expect(f.onMessageRequestsChanged).toHaveBeenCalledTimes(1);
  });

  it("silently drops & acks blocked sender envelopes without decrypting, quarantining, or creating a conversation, and allows requests again after unblock", async () => {
    const f = makeFixture();
    const uid = crypto.randomUUID();
    const dev1 = crypto.randomUUID();
    const dev2 = crypto.randomUUID();

    // First message arrives as a pending request
    const env1 = makeEnvelope(uid, dev1, "first");
    await f.processor.processEnvelope(env1);
    const pendingBefore = await f.processor.listMessageRequests();
    expect(pendingBefore).toHaveLength(1);

    // Block sender -> clears pending requests & stores block
    const blocked = await f.processor.blockSender({
      senderUserId: uid,
      senderDeviceId: dev1,
      senderUsername: "spammer",
      quarantineIds: pendingBefore.map((r) => r.id),
    });
    expect(await f.processor.listMessageRequests()).toHaveLength(0);
    expect(await f.processor.listBlockedSenders()).toHaveLength(1);

    // New envelope from a DIFFERENT device of the same blocked user is silently dropped
    f.onMessageRequestsChanged.mockClear();
    const env2 = makeEnvelope(uid, dev2, "second after block");
    await f.processor.processEnvelope(env2);

    expect(f.acked).toContain(env2.id);
    expect(f.decryptSpy).not.toHaveBeenCalled();
    expect(f.sendEncryptedSpy).not.toHaveBeenCalled();
    expect(await f.processor.listMessageRequests()).toHaveLength(0);
    expect(await f.conversationStore.listAll()).toHaveLength(0);
    expect(f.onMessageRequestsChanged).not.toHaveBeenCalled();

    // Unblock -> future envelopes arrive as message requests again
    await f.processor.unblockSender(blocked.senderKey);
    expect(await f.processor.listBlockedSenders()).toHaveLength(0);

    const env3 = makeEnvelope(uid, dev2, "third after unblock");
    await f.processor.processEnvelope(env3);
    const pendingAfter = await f.processor.listMessageRequests();
    expect(pendingAfter).toHaveLength(1);
    expect(pendingAfter[0]!.serverEnvelopeId).toBe(env3.id);
  });

  it("acceptMessageRequestsFromSender decrypts all grouped envelopes chronologically, returns the conversation, and emits updates", async () => {
    const f = makeFixture();
    const uid = crypto.randomUUID();
    const dev = crypto.randomUUID();

    await f.processor.processEnvelope(makeEnvelope(uid, dev, "msg one"));
    await f.processor.processEnvelope(makeEnvelope(uid, dev, "msg two"));

    const pending = await f.processor.listMessageRequests();
    expect(pending).toHaveLength(2);
    f.onMessageRequestsChanged.mockClear();

    const conv = await f.processor.acceptMessageRequestsFromSender(
      pending.map((r) => r.id),
    );
    expect(conv).not.toBeNull();
    expect(conv!.peerUserId).toBe(uid);
    expect(await f.processor.listMessageRequests()).toHaveLength(0);
    expect(f.onMessageRequestsChanged).toHaveBeenCalledTimes(1);

    const msgs = await f.messageStore.listByConversation(conv!.id, 20);
    expect(msgs.map((m) => m.plaintext)).toEqual(["msg one", "msg two"]);
  });
});
