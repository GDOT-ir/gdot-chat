import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";

import { bytesToBase64 } from "@/lib/crypto/encoding";
import { MemoryEnvelopeAttemptStore, MemorySessionResetCooldownStore } from "@/lib/db/envelope-attempt-store";
import { MemoryEnvelopeQuarantineStore } from "@/lib/db/envelope-quarantine-store";
import { MemoryOutboxStore } from "@/lib/db/outbox-store";
import { MemoryOwnSyncStore } from "@/lib/db/own-sync-store";
import type { LocalMessage } from "@/lib/db/types";
import { serializeSentTranscript } from "@/lib/protocol/own-sync";
import { parseSignalPlaintext, serializeReceiptPayload, serializeTextPayload } from "@/lib/protocol/payload";
import { InboundEnvelopeProcessor } from "@/lib/session/inbound/inbound-envelope-processor";
import { SyncService } from "@/lib/session/sync-service";
import {
  MemoryConversationStore,
  MemoryIdentityStore,
  MemoryMessageStore,
  MemoryReactionStore,
  MemorySessionStore,
} from "@/lib/test/memory-stores";

function setupInbound() {
  let now = 1_850_000_000_000;
  const self = randomUUID();
  const thisDevice = randomUUID();
  const otherOwnDevice = randomUUID();
  const peer = randomUUID();
  const peerDevice = randomUUID();
  const conversationId = randomUUID();
  const messageStore = new MemoryMessageStore();
  const conversationStore = new MemoryConversationStore();
  const ownSyncStore = new MemoryOwnSyncStore(() => messageStore.messages.values());
  const outboxStore = new MemoryOutboxStore();
  const deliveredEvents: { conversationId: string; localMessageId: string }[] = [];
  conversationStore.conversations.set(conversationId, {
    id: conversationId,
    peerUserId: peer,
    peerUsername: "peer",
    peerDeviceId: peerDevice,
    lastMessagePreview: "",
    lastMessageAt: 0,
    unreadCount: 0,
  });
  const processor = new InboundEnvelopeProcessor({
    messagesApi: { ack: async () => undefined } as never,
    signalService: {
      decryptIncoming: async (_u: string, _d: string, _t: number, ct: Uint8Array) =>
        new TextDecoder().decode(ct),
      getIdentityTrust: async () => ({ keyChanged: false, verified: true, hasRemote: true }),
    } as never,
    messageStore,
    conversationStore,
    reactionStore: new MemoryReactionStore(),
    quarantineStore: new MemoryEnvelopeQuarantineStore(),
    attemptStore: new MemoryEnvelopeAttemptStore(),
    sessionResetApi: { request: async () => undefined } as never,
    sessionResetCooldown: new MemorySessionResetCooldownStore(),
    mediaTransfer: null,
    outboxStore,
    isDbReady: () => true,
    clock: () => now,
    localUserId: () => self,
    localDeviceId: async () => thisDevice,
    ownSyncStore,
    resolvePeerDeviceId: async (u: string) => (u === peer ? peerDevice : null),
    resolveUsername: async (u: string) => (u === peer ? "peer" : null),
    onMessageDelivered: (cid: string, mid: string) => deliveredEvents.push({ conversationId: cid, localMessageId: mid }),
  } as never);
  const env = (from: { user: string; device: string }, plaintext: string) => ({
    id: randomUUID(),
    senderUserId: from.user,
    senderDeviceId: from.device,
    messageType: 2,
    ciphertextBase64: bytesToBase64(new TextEncoder().encode(plaintext)),
    createdAt: new Date(now).toISOString(),
  });
  return {
    processor,
    messageStore,
    conversationStore,
    outboxStore,
    deliveredEvents,
    conversationId,
    peer,
    peerDevice,
    own: { user: self, device: otherOwnDevice },
    them: { user: peer, device: peerDevice },
    env,
    get now() { return now; },
    advance: (ms: number) => { now += ms; },
  };
}

function setupSync(opts?: { readReceiptsEnabled?: () => boolean; failNextSend?: boolean }) {
  const me = randomUUID();
  const myDevice = randomUUID();
  const myOther = randomUUID();
  const peer = randomUUID();
  const peerDevice = randomUUID();
  const conversationId = randomUUID();
  const sent: { userId: string; deviceId: string; plaintext: string }[] = [];
  let shouldFail = opts?.failNextSend ?? false;
  const identity = new MemoryIdentityStore();
  identity.local = {
    userId: me,
    deviceId: myDevice,
    username: "me",
    registrationId: 1,
    identityKeyPublic: new Uint8Array(32),
  };
  const conversations = new MemoryConversationStore();
  conversations.conversations.set(conversationId, {
    id: conversationId,
    peerUserId: peer,
    peerUsername: "peer",
    peerDeviceId: peerDevice,
    lastMessagePreview: "",
    lastMessageAt: 0,
    unreadCount: 0,
  });
  const sync = new SyncService(
    {
      abortBackground: async () => undefined,
      send: async (req: { recipientUserId: string; recipientDeviceId: string; ciphertextBase64: string }) => {
        if (shouldFail) {
          shouldFail = false;
          throw new Error("offline");
        }
        sent.push({
          userId: req.recipientUserId,
          deviceId: req.recipientDeviceId,
          plaintext: Buffer.from(req.ciphertextBase64, "base64").toString("utf8"),
        });
        return { envelopeId: randomUUID() };
      },
    } as never,
    {
      runWithTransportPaused: async <T>(fn: () => Promise<T>) => fn(),
      setPreKeysLowHandler: () => undefined,
      setSessionResetHandler: () => undefined,
      setEnvelopeHandler: () => undefined,
      setConnectionHandler: () => undefined,
    } as never,
    {
      encryptOutgoing: async (userId: string, deviceId: string, plaintext: string) => ({
        recipientUserId: userId,
        recipientDeviceId: deviceId,
        messageType: 2,
        ciphertextBase64: Buffer.from(plaintext).toString("base64"),
      }),
      replenishLocalPreKeysIfNeeded: async () => undefined,
    } as never,
    new MemoryMessageStore(),
    conversations,
    identity,
    { getAccessToken: async () => "tok", clearSessionExpired: async () => undefined, getDeviceId: async () => myDevice } as never,
    new MemoryReactionStore(),
    null,
    {
      quarantineStore: new MemoryEnvelopeQuarantineStore(),
      attemptStore: new MemoryEnvelopeAttemptStore(),
      sessionResetApi: { request: async () => undefined } as never,
      sessionStore: new MemorySessionStore(),
      outboxStore: new MemoryOutboxStore(),
      readReceiptsEnabled: opts?.readReceiptsEnabled,
      deviceDirectory: {
        sendableDevices: async (userId: string) =>
          userId === me ? [{ deviceId: myDevice }, { deviceId: myOther }] : [{ deviceId: peerDevice }],
      },
    },
  );
  return { sync, sent, peer, peerDevice, conversationId };
}

describe("1:1 E2EE read receipts (N4-14)", () => {
  it("advances outgoing message sent -> delivered -> read monotonically and never downgrades on late delivered", async () => {
    const t = setupInbound();
    const localId = randomUUID();
    const clientId = randomUUID();
    const msg: LocalMessage = {
      id: localId,
      clientId,
      conversationId: t.conversationId,
      direction: "outgoing",
      kind: "text",
      plaintext: "hi",
      status: "sent",
      senderDeviceId: randomUUID(),
      createdAt: t.now,
    };
    await t.messageStore.insert(msg);
    await t.outboxStore.upsertPending({
      clientMessageId: clientId,
      localMessageId: localId,
      conversationId: t.conversationId,
      peerUserId: t.peer,
      peerDeviceId: t.peerDevice,
      plaintext: "hi",
      payloadKind: "text",
      createdAt: t.now,
      expiresAt: t.now + 60_000,
    });

    // 1) delivered receipt
    await t.processor.processEnvelope(t.env(t.them, serializeReceiptPayload([clientId], { kind: "delivered" })));
    expect((await t.messageStore.getByClientId(clientId))?.status).toBe("delivered");

    // 2) read receipt
    await t.processor.processEnvelope(t.env(t.them, serializeReceiptPayload([clientId], { kind: "read" })));
    expect((await t.messageStore.getByClientId(clientId))?.status).toBe("read");
    expect(t.deliveredEvents).toHaveLength(2);

    // 3) late duplicate delivered receipt must NEVER downgrade read
    await t.processor.processEnvelope(t.env(t.them, serializeReceiptPayload([clientId], { kind: "delivered" })));
    expect((await t.messageStore.getByClientId(clientId))?.status).toBe("read");
    expect(t.deliveredEvents).toHaveLength(2);
  });

  it("preserves parked read receipt when transcript arrives later, even if a delivered receipt also arrives", async () => {
    const t = setupInbound();
    const clientId = randomUUID();

    // Read receipt arrives first, then a late delivered receipt before transcript
    await t.processor.processEnvelope(t.env(t.them, serializeReceiptPayload([clientId], { kind: "read" })));
    await t.processor.processEnvelope(t.env(t.them, serializeReceiptPayload([clientId], { kind: "delivered" })));

    // Now the sent transcript from our other own device lands
    const inner = serializeTextPayload("sent from tablet", clientId);
    await t.processor.processEnvelope(
      t.env(t.own, serializeSentTranscript({ to: t.peer, ts: t.now, inner })),
    );
    expect((await t.messageStore.getByClientId(clientId))?.status).toBe("read");
  });

  it("sendDirectReadReceipts sends E2EE read receipt to peer only, deduplicates, and retries after error", async () => {
    const t = setupSync({ failNextSend: true });
    const m1 = randomUUID();
    const m2 = randomUUID();

    // First attempt fails (offline): IDs are released so retry works
    await expect(t.sync.sendDirectReadReceipts(t.conversationId, [m1])).rejects.toThrow("offline");
    expect(t.sent).toHaveLength(0);

    // Retry succeeds and goes to peer only (never own other device)
    expect(await t.sync.sendDirectReadReceipts(t.conversationId, [m1])).toBe(true);
    expect(t.sent).toHaveLength(1);
    expect(t.sent[0]!.userId).toBe(t.peer);
    const parsed = parseSignalPlaintext(t.sent[0]!.plaintext);
    expect(parsed.kind).toBe("receipt");
    if (parsed.kind === "receipt") {
      expect(parsed.payload.kind).toBe("read");
      expect(parsed.payload.messageIds).toEqual([m1]);
    }

    // Duplicate call is a no-op; mixed call sends only the unseen ID
    expect(await t.sync.sendDirectReadReceipts(t.conversationId, [m1])).toBe(false);
    expect(await t.sync.sendDirectReadReceipts(t.conversationId, [m1, m2])).toBe(true);
    expect(t.sent).toHaveLength(2);
    const parsed2 = parseSignalPlaintext(t.sent[1]!.plaintext);
    if (parsed2.kind === "receipt") {
      expect(parsed2.payload.messageIds).toEqual([m2]);
    }
  });

  it("suppresses outbound 1:1 read receipts when privacy toggle is disabled or conversation does not exist", async () => {
    const enabled = vi.fn(() => false);
    const t = setupSync({ readReceiptsEnabled: enabled });
    expect(await t.sync.sendDirectReadReceipts(t.conversationId, [randomUUID()])).toBe(false);
    expect(t.sent).toHaveLength(0);

    enabled.mockReturnValue(true);
    expect(await t.sync.sendDirectReadReceipts("request:" + randomUUID(), [randomUUID()])).toBe(false);
    expect(t.sent).toHaveLength(0);
  });
});
