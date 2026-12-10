import { describe, expect, it, vi } from "vitest";

import { bytesToBase64 } from "@/lib/crypto/encoding";
import {
  MemoryConversationStore,
  MemoryMessageStore,
  MemoryReactionStore,
} from "@/lib/test/memory-stores";
import {
  MemoryEnvelopeAttemptStore,
  MemorySessionResetCooldownStore,
} from "@/lib/db/envelope-attempt-store";
import { MemoryEnvelopeQuarantineStore } from "@/lib/db/envelope-quarantine-store";
import { MemoryOutboxStore } from "@/lib/db/outbox-store";
import {
  serializeReactionPayload,
  serializeReceiptPayload,
  serializeTextPayload,
} from "@/lib/protocol/payload";
import {
  ENVELOPE_MAX_ATTEMPTS,
  UNDISPLAYABLE_MESSAGE_PLACEHOLDER,
} from "@/lib/session/inbound/constants";

import { InboundEnvelopeProcessor } from "./inbound-envelope-processor";

function fakeClock(start = 1_000_000) {
  let now = start;
  return {
    now: () => now,
    advance: (ms: number) => {
      now += ms;
    },
  };
}

function makeProcessor(opts?: {
  decrypt?: (userId: string, type: 2 | 3, ct: Uint8Array) => Promise<string>;
  keyChanged?: boolean;
  mediaTransfer?: unknown;
  extra?: Record<string, unknown>;
}) {
  const clock = fakeClock();
  const messageStore = new MemoryMessageStore();
  const conversationStore = new MemoryConversationStore();
  const quarantineStore = new MemoryEnvelopeQuarantineStore();
  const attemptStore = new MemoryEnvelopeAttemptStore();
  const acked: string[] = [];
  const resets: string[] = [];
  const logs: { envelopeId: string; errorClass: string; errorName: string }[] =
    [];

  const peerUserId = crypto.randomUUID();
  const peerDeviceId = crypto.randomUUID();
  const conversationId = crypto.randomUUID();

  const processor = new InboundEnvelopeProcessor({
    messagesApi: {
      ack: async (id: string) => {
        acked.push(id);
      },
    } as never,
    signalService: {
      decryptIncoming:
        opts?.decrypt ??
        (async () => {
          throw new Error("Bad MAC");
        }),
      getIdentityTrust: async () => ({
        keyChanged: opts?.keyChanged ?? false,
        verified: false,
        hasRemote: true,
      }),
    } as never,
    messageStore,
    conversationStore,
    reactionStore: new MemoryReactionStore(),
    quarantineStore,
    attemptStore,
    sessionResetApi: {
      request: async (targetDeviceId: string) => {
        resets.push(targetDeviceId);
      },
    } as never,
    sessionResetCooldown: new MemorySessionResetCooldownStore(),
    mediaTransfer: (opts?.mediaTransfer as never) ?? null,
    isDbReady: () => true,
    clock: () => clock.now(),
    logFailure: (e) => logs.push(e),
    ...(opts?.extra ?? {}),
  });

  return {
    processor,
    clock,
    messageStore,
    conversationStore,
    quarantineStore,
    attemptStore,
    acked,
    resets,
    logs,
    peerUserId,
    peerDeviceId,
    conversationId,
    async seedConversation() {
      await conversationStore.upsert({
        id: conversationId,
        peerUserId,
        peerUsername: `u_${peerUserId.slice(0, 8)}`,
        peerDeviceId,
        lastMessagePreview: "",
        lastMessageAt: 0,
        unreadCount: 0,
      });
    },
  };
}

describe("InboundEnvelopeProcessor (unit)", () => {
  it("acks and placeholders permanent decrypt failures", async () => {
    const ctx = makeProcessor({
      decrypt: async () => {
        throw new Error("Duplicate message");
      },
    });
    await ctx.seedConversation();
    const envelopeId = crypto.randomUUID();
    await ctx.processor.processEnvelope({
      id: envelopeId,
      senderDeviceId: ctx.peerDeviceId,
      senderUserId: ctx.peerUserId,
      messageType: 2,
      ciphertextBase64: bytesToBase64(new Uint8Array([1, 2, 3])),
      createdAt: new Date(ctx.clock.now()).toISOString(),
    });
    expect(ctx.acked).toEqual([envelopeId]);
    const msgs = [...ctx.messageStore.messages.values()];
    expect(msgs).toHaveLength(1);
    expect(msgs[0]!.plaintext).toBe(UNDISPLAYABLE_MESSAGE_PLACEHOLDER);
    expect(ctx.logs[0]?.errorClass).toBe("permanent");
  });

  it("does not ack transient failures until attempts exhausted", async () => {
    const ctx = makeProcessor({
      decrypt: async () => {
        throw new Error("database is locked");
      },
    });
    await ctx.seedConversation();
    const envelopeId = crypto.randomUUID();
    const env = {
      id: envelopeId,
      senderDeviceId: ctx.peerDeviceId,
      senderUserId: ctx.peerUserId,
      messageType: 2 as const,
      ciphertextBase64: bytesToBase64(new Uint8Array([9])),
      createdAt: new Date(ctx.clock.now()).toISOString(),
    };
    for (let i = 0; i < ENVELOPE_MAX_ATTEMPTS - 1; i++) {
      await ctx.processor.processEnvelope(env);
      expect(ctx.acked).toEqual([]);
    }
    await ctx.processor.processEnvelope(env);
    expect(ctx.acked).toEqual([envelopeId]);
    expect(
      [...ctx.messageStore.messages.values()][0]!.plaintext,
    ).toBe(UNDISPLAYABLE_MESSAGE_PLACEHOLDER);
  });

  it("quarantines needs_user failures and acks server", async () => {
    const ctx = makeProcessor({
      keyChanged: true,
      decrypt: async () => {
        throw new Error("Bad MAC");
      },
    });
    await ctx.seedConversation();
    const envelopeId = crypto.randomUUID();
    await ctx.processor.processEnvelope({
      id: envelopeId,
      senderDeviceId: ctx.peerDeviceId,
      senderUserId: ctx.peerUserId,
      messageType: 3,
      ciphertextBase64: bytesToBase64(new Uint8Array([4, 5])),
      createdAt: new Date(ctx.clock.now()).toISOString(),
    });
    expect(ctx.acked).toEqual([envelopeId]);
    const q = await ctx.quarantineStore.listPendingIdentityForPeer(ctx.peerUserId);
    expect(q).toHaveLength(1);
    expect(q[0]!.kind).toBe("identity_key");
    expect(ctx.messageStore.messages.size).toBe(0);
  });

  it("quarantines unknown sender as message_request and acks", async () => {
    const ctx = makeProcessor();
    const envelopeId = crypto.randomUUID();
    const senderDeviceId = crypto.randomUUID();
    const senderUserId = crypto.randomUUID();
    await ctx.processor.processEnvelope({
      id: envelopeId,
      senderDeviceId,
      senderUserId,
      messageType: 2,
      ciphertextBase64: bytesToBase64(new Uint8Array([7])),
      createdAt: new Date(ctx.clock.now()).toISOString(),
    });
    expect(ctx.acked).toEqual([envelopeId]);
    const reqs = await ctx.processor.listMessageRequests();
    expect(reqs).toHaveLength(1);
    expect(reqs[0]!.kind).toBe("message_request");
  });

  it("acks invalid structured media descriptor with placeholder", async () => {
    const bad = JSON.stringify({
      v: 1,
      t: "media",
      kind: "voice",
      attachmentId: "short",
    });
    const ctx = makeProcessor({
      decrypt: async () => bad,
    });
    await ctx.seedConversation();
    const envelopeId = crypto.randomUUID();
    await ctx.processor.processEnvelope({
      id: envelopeId,
      senderDeviceId: ctx.peerDeviceId,
      senderUserId: ctx.peerUserId,
      messageType: 2,
      ciphertextBase64: bytesToBase64(new Uint8Array([1])),
      createdAt: new Date(ctx.clock.now()).toISOString(),
    });
    expect(ctx.acked).toEqual([envelopeId]);
    expect(
      [...ctx.messageStore.messages.values()][0]!.plaintext,
    ).toBe(UNDISPLAYABLE_MESSAGE_PLACEHOLDER);
  });

  it("isolates ingestIncomingMedia failures without aborting later work", async () => {
    const { encodeMediaKey, encodeNoncePrefix, MEDIA_ALGORITHM } = await import(
      "@/lib/protocol/payload"
    );
    const ingest = vi.fn(async () => {
      throw new Error("chunk missing");
    });
    let calls = 0;
    const ctx = makeProcessor({
      decrypt: async () => {
        calls++;
        if (calls === 1) {
          return JSON.stringify({
            v: 1,
            t: "media",
            kind: "voice",
            attachmentId: "11111111-1111-1111-1111-111111111111",
            algorithm: MEDIA_ALGORITHM,
            size: 10,
            chunkSize: 4 * 1024 * 1024,
            chunkCount: 1,
            mimeType: "audio/mp4",
            key: encodeMediaKey(new Uint8Array(32).fill(1)),
            noncePrefix: encodeNoncePrefix(new Uint8Array(8).fill(2)),
          });
        }
        return JSON.stringify({ v: 1, t: "text", text: "second" });
      },
      mediaTransfer: {
        ingestIncomingMedia: ingest,
        downloadAttachment: vi.fn(),
      },
    });
    await ctx.seedConversation();

    const e1 = crypto.randomUUID();
    const e2 = crypto.randomUUID();
    await ctx.processor.processEnvelope({
      id: e1,
      senderDeviceId: ctx.peerDeviceId,
      senderUserId: ctx.peerUserId,
      messageType: 2,
      ciphertextBase64: bytesToBase64(new Uint8Array([1])),
      createdAt: new Date(ctx.clock.now()).toISOString(),
    });
    await ctx.processor.processEnvelope({
      id: e2,
      senderDeviceId: ctx.peerDeviceId,
      senderUserId: ctx.peerUserId,
      messageType: 2,
      ciphertextBase64: bytesToBase64(new Uint8Array([2])),
      createdAt: new Date(ctx.clock.now()).toISOString(),
    });
    expect(ingest).toHaveBeenCalled();
    const texts = [...ctx.messageStore.messages.values()].map((m) => m.plaintext);
    expect(texts).toContain("second");
  });

  it("requests session reset once for missing session (cooldown)", async () => {
    const ctx = makeProcessor({
      decrypt: async () => {
        throw new Error("No valid sessions");
      },
    });
    await ctx.seedConversation();
    const e1 = crypto.randomUUID();
    const e2 = crypto.randomUUID();
    const base = {
      senderDeviceId: ctx.peerDeviceId,
      senderUserId: ctx.peerUserId,
      messageType: 2 as const,
      ciphertextBase64: bytesToBase64(new Uint8Array([1])),
      createdAt: new Date(ctx.clock.now()).toISOString(),
    };
    await ctx.processor.processEnvelope({ ...base, id: e1 });
    await ctx.processor.processEnvelope({ ...base, id: e2 });
    expect(ctx.resets).toEqual([ctx.peerDeviceId]);
  });

  it("pauses when db not ready (no ack)", async () => {
    const ctx = makeProcessor();
    await ctx.seedConversation();
    (ctx.processor as unknown as { deps: { isDbReady: () => boolean } }).deps.isDbReady =
      () => false;
    const envelopeId = crypto.randomUUID();
    await ctx.processor.processEnvelope({
      id: envelopeId,
      senderDeviceId: ctx.peerDeviceId,
      senderUserId: ctx.peerUserId,
      messageType: 2,
      ciphertextBase64: bytesToBase64(new Uint8Array([1])),
      createdAt: new Date(ctx.clock.now()).toISOString(),
    });
    expect(ctx.acked).toEqual([]);
  });
});

describe("InboundEnvelopeProcessor delivery receipts + dedupe", () => {
  function setupReceipts() {
    let now = 2_000_000;
    const clock = () => now;
    const advance = (ms: number) => {
      now += ms;
    };
    const messageStore = new MemoryMessageStore();
    const conversationStore = new MemoryConversationStore();
    const quarantineStore = new MemoryEnvelopeQuarantineStore();
    const attemptStore = new MemoryEnvelopeAttemptStore();
    const outboxStore = new MemoryOutboxStore();
    const acked: string[] = [];
    const receiptsSent: string[] = [];

    const peerUserId = crypto.randomUUID();
    const peerDeviceId = crypto.randomUUID();
    const conversationId = crypto.randomUUID();

    conversationStore.conversations.set(conversationId, {
      id: conversationId,
      peerUserId,
      peerUsername: "peer",
      peerDeviceId,
      lastMessagePreview: "",
      lastMessageAt: 0,
      unreadCount: 0,
    });

    let decryptPlaintext = serializeTextPayload("hi");

    const processor = new InboundEnvelopeProcessor({
      messagesApi: {
        ack: async (id: string) => {
          acked.push(id);
        },
      } as never,
      signalService: {
        decryptIncoming: async () => decryptPlaintext,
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
      attemptStore,
      sessionResetApi: { request: async () => undefined } as never,
      sessionResetCooldown: new MemorySessionResetCooldownStore(),
      mediaTransfer: null,
      outboxStore,
      sendEncrypted: async (_c, plaintext: string) => {
        receiptsSent.push(plaintext);
      },
      isDbReady: () => true,
      clock,
    });

    return {
      processor,
      messageStore,
      outboxStore,
      acked,
      receiptsSent,
      peerUserId,
      peerDeviceId,
      conversationId,
      setPlaintext: (v: string) => {
        decryptPlaintext = v;
      },
      advance,
      clock: () => now,
      env: (overrides?: Partial<{ id: string }>) => ({
        id: overrides?.id ?? crypto.randomUUID(),
        senderDeviceId: peerDeviceId,
        senderUserId: peerUserId,
        messageType: 2 as const,
        ciphertextBase64: bytesToBase64(new Uint8Array([1, 2, 3])),
        createdAt: new Date(now).toISOString(),
      }),
    };
  }

  it("sends encrypted receipt after successful text decrypt with clientMessageId", async () => {
    const ctx = setupReceipts();
    const clientMessageId = crypto.randomUUID();
    ctx.setPlaintext(serializeTextPayload("deliver-me", clientMessageId));
    await ctx.processor.processEnvelope(ctx.env());
    expect(ctx.acked).toHaveLength(1);
    expect(ctx.receiptsSent).toHaveLength(1);
    const parsed = JSON.parse(ctx.receiptsSent[0]!);
    expect(parsed.t).toBe("receipt");
    expect(parsed.messageIds).toEqual([clientMessageId]);
    const msgs = await ctx.messageStore.listByConversation(ctx.conversationId, 10);
    expect(msgs).toHaveLength(1);
    expect(msgs[0]?.clientId).toBe(clientMessageId);
  });

  it("dedupes resends by clientMessageId and still acks + receipts", async () => {
    const ctx = setupReceipts();
    const clientMessageId = crypto.randomUUID();
    ctx.setPlaintext(serializeTextPayload("once", clientMessageId));
    await ctx.processor.processEnvelope(ctx.env());
    await ctx.processor.processEnvelope(ctx.env());
    const msgs = await ctx.messageStore.listByConversation(ctx.conversationId, 10);
    expect(msgs).toHaveLength(1);
    expect(ctx.acked).toHaveLength(2);
    expect(ctx.receiptsSent.length).toBeGreaterThanOrEqual(2);
  });

  it("marks outgoing delivered and purges outbox on receipt payload", async () => {
    const ctx = setupReceipts();
    const clientMessageId = crypto.randomUUID();
    const localId = crypto.randomUUID();
    await ctx.messageStore.insert({
      id: localId,
      clientId: clientMessageId,
      conversationId: ctx.conversationId,
      direction: "outgoing",
      kind: "text",
      plaintext: "awaiting",
      status: "sent",
      senderDeviceId: "me",
      createdAt: ctx.clock(),
    });
    await ctx.outboxStore.upsertPending({
      clientMessageId,
      localMessageId: localId,
      conversationId: ctx.conversationId,
      peerUserId: ctx.peerUserId,
      peerDeviceId: ctx.peerDeviceId,
      plaintext: "awaiting",
      createdAt: ctx.clock(),
      expiresAt: ctx.clock() + 86_400_000,
    });
    ctx.setPlaintext(serializeReceiptPayload([clientMessageId]));
    await ctx.processor.processEnvelope(ctx.env());
    const local = await ctx.messageStore.getById(localId);
    expect(local?.status).toBe("delivered");
    expect(await ctx.outboxStore.get(clientMessageId)).toBeNull();
    expect(ctx.acked).toHaveLength(1);
    // receipts are control messages — no chat row
    const msgs = await ctx.messageStore.listByConversation(ctx.conversationId, 10);
    expect(msgs.filter((m) => m.direction === "incoming")).toHaveLength(0);
  });
});

describe("InboundEnvelopeProcessor own-device control (step 8)", () => {
  function setup(consume: boolean) {
    const selfUserId = crypto.randomUUID();
    const own = vi.fn(async () => consume);
    const skd = vi.fn(async () => false);
    const plaintext = JSON.stringify({ t: "gdot.own.usk_request.v1" });
    const ctx = makeProcessor({
      decrypt: async () => plaintext,
      extra: {
        localUserId: async () => selfUserId,
        ingestOwnDeviceControl: own,
        ingestSenderKeyDistribution: skd,
      },
    });
    return { ctx, selfUserId, own, skd, plaintext };
  }
  const envFrom = (senderUserId: string) => ({
    id: crypto.randomUUID(),
    senderDeviceId: crypto.randomUUID(),
    senderUserId,
    messageType: 2 as const,
    ciphertextBase64: bytesToBase64(new Uint8Array([1, 2, 3])),
    createdAt: new Date().toISOString(),
  });

  it("our own other device reaches the control handler without a conversation; consumed → acked, nothing stored", async () => {
    const s = setup(true);
    const env = envFrom(s.selfUserId);
    await s.ctx.processor.processEnvelope(env);
    expect(s.own).toHaveBeenCalledWith(s.plaintext, { senderUserId: s.selfUserId, senderDeviceId: env.senderDeviceId, channel: "direct" });
    expect(s.skd).not.toHaveBeenCalled();
    expect(s.ctx.acked).toEqual([env.id]);
    expect(await s.ctx.processor.listMessageRequests()).toHaveLength(0);
  });

  it("not own-device control → falls through to sender-key handling", async () => {
    const s = setup(false);
    const env = envFrom(s.selfUserId);
    await s.ctx.processor.processEnvelope(env);
    expect(s.own).toHaveBeenCalledTimes(1);
    expect(s.skd).toHaveBeenCalledTimes(1);
  });

  it("receipts and unknown content from our own other devices are acked, never message requests", async () => {
    for (const body of [
      serializeReceiptPayload([crypto.randomUUID()], { kind: "delivered" }),
      "plain text from my other phone",
    ]) {
      const selfUserId = crypto.randomUUID();
      const ctx = makeProcessor({
        decrypt: async () => body,
        extra: { localUserId: async () => selfUserId, ingestOwnDeviceControl: async () => false, ingestSenderKeyDistribution: async () => false },
      });
      const env = envFrom(selfUserId);
      await ctx.processor.processEnvelope(env);
      expect(ctx.acked).toEqual([env.id]);
      expect(await ctx.processor.listMessageRequests()).toHaveLength(0);
    }
  });

  it("a stranger is still a message request (never reaches the own-device handler)", async () => {
    const s = setup(true);
    const env = envFrom(crypto.randomUUID());
    await s.ctx.processor.processEnvelope(env);
    expect(s.own).not.toHaveBeenCalled();
    expect(await s.ctx.processor.listMessageRequests()).toHaveLength(1);
  });
});

describe("reactions on group messages (round 9 flake fix)", () => {
  // In a group the relay makes one envelope per recipient device, so the sender's stored server
  // envelope id is only one of them. The sender's stable client id is what every device shares.
  function groupEnv(groupId: string, senderUserId: string, senderDeviceId: string) {
    return {
      id: crypto.randomUUID(),
      senderDeviceId,
      senderUserId,
      messageType: 4,
      ciphertextBase64: bytesToBase64(new Uint8Array([1, 2, 3])),
      createdAt: new Date().toISOString(),
      groupId,
    };
  }

  async function scenario(reaction: { targetServerEnvelopeId: string; targetClientMessageId?: string }, local: { serverEnvelopeId: string; clientId: string }) {
    const groupId = crypto.randomUUID();
    const senderUser = crypto.randomUUID();
    const senderDevice = crypto.randomUUID();
    const reactionStore = new MemoryReactionStore();
    const ctx = makeProcessor({
      extra: {
        reactionStore,
        decryptGroupCiphertext: async () => ({
          text: serializeReactionPayload({ op: "add", emoji: "🔥", ...reaction }),
        }),
      },
    });
    const localId = crypto.randomUUID();
    await ctx.messageStore.insert({
      id: localId,
      clientId: local.clientId,
      conversationId: groupId,
      direction: "outgoing",
      kind: "text",
      plaintext: "hello group",
      status: "sent",
      senderDeviceId: "me",
      createdAt: 1,
      serverEnvelopeId: local.serverEnvelopeId,
    });
    await ctx.processor.processEnvelope(groupEnv(groupId, senderUser, senderDevice));
    return { reactions: await reactionStore.listForMessage(localId) };
  }

  const E1 = "11111111-1111-4111-8111-111111111111"; // envelope id the sender recorded
  const E2 = "22222222-2222-4222-8222-222222222222"; // envelope id the reacting device received
  const CID = "client-stable-id-0001";

  it("finds the message by the sender's client id when the envelope ids differ", async () => {
    const r = await scenario({ targetServerEnvelopeId: E2, targetClientMessageId: CID }, { serverEnvelopeId: E1, clientId: CID });
    expect(r.reactions).toHaveLength(1);
  });

  it("still finds the message by the server envelope id (older apps send only that)", async () => {
    const r = await scenario({ targetServerEnvelopeId: E1 }, { serverEnvelopeId: E1, clientId: CID });
    expect(r.reactions).toHaveLength(1);
  });

  it("accepts a client id sent in the legacy envelope-id field", async () => {
    const r = await scenario({ targetServerEnvelopeId: CID }, { serverEnvelopeId: E1, clientId: CID });
    expect(r.reactions).toHaveLength(1);
  });

  it("ignores a reaction whose ids match no message", async () => {
    const r = await scenario({ targetServerEnvelopeId: E2, targetClientMessageId: "some-other-client-id" }, { serverEnvelopeId: E1, clientId: CID });
    expect(r.reactions).toHaveLength(0);
  });
});
