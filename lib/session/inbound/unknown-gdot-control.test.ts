/**
 * P2-07: control envelopes ({"type":"gdot.…"}) that no handler consumed — e.g. a control message
 * from a newer app version — are acked and dropped silently: never stored, never shown as raw JSON,
 * no unread bump. Ordinary chat text (including a user typing that same JSON) still arrives.
 */
import { describe, expect, it } from "vitest";

import { bytesToBase64 } from "@/lib/crypto/encoding";
import { MemoryEnvelopeAttemptStore, MemorySessionResetCooldownStore } from "@/lib/db/envelope-attempt-store";
import { MemoryEnvelopeQuarantineStore } from "@/lib/db/envelope-quarantine-store";
import { serializeTextPayload } from "@/lib/protocol/payload";
import { MemoryConversationStore, MemoryMessageStore, MemoryReactionStore } from "@/lib/test/memory-stores";

import { InboundEnvelopeProcessor } from "./inbound-envelope-processor";
import { isUnknownGdotControlPlaintext } from "./structured-payload";

function setup() {
  const messageStore = new MemoryMessageStore();
  const conversationStore = new MemoryConversationStore();
  const acked: string[] = [];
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
  let plaintext = "";
  const controlSeen: string[] = [];
  const processor = new InboundEnvelopeProcessor({
    messagesApi: { ack: async (id: string) => void acked.push(id) } as never,
    signalService: {
      decryptIncoming: async () => plaintext,
      getIdentityTrust: async () => ({ keyChanged: false, verified: false, hasRemote: true }),
    } as never,
    messageStore,
    conversationStore,
    reactionStore: new MemoryReactionStore(),
    quarantineStore: new MemoryEnvelopeQuarantineStore(),
    attemptStore: new MemoryEnvelopeAttemptStore(),
    sessionResetApi: { request: async () => undefined } as never,
    sessionResetCooldown: new MemorySessionResetCooldownStore(),
    mediaTransfer: null,
    sendEncrypted: async () => undefined,
    // Known control handlers (sender keys, own-device control…) consume nothing in these tests.
    ingestSenderKeyDistribution: async (p: string) => {
      controlSeen.push(p);
      return false;
    },
    isDbReady: () => true,
    clock: () => 5_000_000,
  } as never);
  return {
    processor,
    acked,
    controlSeen,
    messageStore,
    conversationStore,
    conversationId,
    set: (p: string) => {
      plaintext = p;
    },
    env: () => ({
      id: crypto.randomUUID(),
      senderDeviceId: peerDeviceId,
      senderUserId: peerUserId,
      messageType: 2 as const,
      ciphertextBase64: bytesToBase64(new Uint8Array([1, 2, 3])),
      createdAt: new Date(5_000_000).toISOString(),
    }),
  };
}

describe("isUnknownGdotControlPlaintext", () => {
  it("matches raw gdot.* control envelopes only", () => {
    expect(isUnknownGdotControlPlaintext(JSON.stringify({ type: "gdot.own.future.v2", data: "x" }))).toBe(true);
    expect(isUnknownGdotControlPlaintext(' {"type":"gdot.something_new.v9"} ')).toBe(true);
    expect(isUnknownGdotControlPlaintext(JSON.stringify({ type: "gdot.own.usk_update.v1" }))).toBe(true);
  });

  it("never matches chat payloads, other JSON, or plain text", () => {
    expect(isUnknownGdotControlPlaintext(serializeTextPayload('{"type":"gdot.foo"}'))).toBe(false);
    expect(isUnknownGdotControlPlaintext(JSON.stringify({ v: 1, t: "text", text: "hi", type: "gdot.x" }))).toBe(false);
    expect(isUnknownGdotControlPlaintext(JSON.stringify({ type: "gdotx.foo" }))).toBe(false);
    expect(isUnknownGdotControlPlaintext(JSON.stringify({ type: "other.gdot.foo" }))).toBe(false);
    expect(isUnknownGdotControlPlaintext(JSON.stringify({ type: 42 }))).toBe(false);
    expect(isUnknownGdotControlPlaintext(JSON.stringify([{ type: "gdot.foo" }]))).toBe(false);
    expect(isUnknownGdotControlPlaintext("{not json")).toBe(false);
    expect(isUnknownGdotControlPlaintext("hello gdot.own.x")).toBe(false);
  });
});

describe("InboundEnvelopeProcessor: unknown gdot.* control envelopes (P2-07)", () => {
  it.each([
    JSON.stringify({ type: "gdot.own.future.v2", payload: { a: 1 } }),
    JSON.stringify({ type: "gdot.group.brand_new.v1" }),
    JSON.stringify({ type: "gdot.own.usk_update.v1", fromAContact: true }),
  ])("acks and drops %s without storing, rendering or bumping unread", async (raw) => {
    const ctx = setup();
    ctx.set(raw);
    const env = ctx.env();
    await ctx.processor.processEnvelope(env);
    expect(ctx.acked).toEqual([env.id]);
    expect(ctx.controlSeen).toEqual([raw]); // known handlers still get first look
    expect(await ctx.messageStore.listByConversation(ctx.conversationId, 10)).toHaveLength(0);
    const c = (await ctx.conversationStore.getById(ctx.conversationId))!;
    expect(c.unreadCount).toBe(0);
    expect(c.lastMessagePreview).toBe("");
  });

  it("still delivers normal chat text, including a user typing control-looking JSON", async () => {
    const ctx = setup();
    const typed = '{"type":"gdot.own.future.v2"}';
    ctx.set(serializeTextPayload(typed, crypto.randomUUID()));
    await ctx.processor.processEnvelope(ctx.env());
    ctx.set(serializeTextPayload("hello", crypto.randomUUID()));
    await ctx.processor.processEnvelope(ctx.env());
    const msgs = await ctx.messageStore.listByConversation(ctx.conversationId, 10);
    expect(msgs.map((m) => m.plaintext).sort()).toEqual([typed, "hello"].sort());
    expect(ctx.conversationStore.conversations.get(ctx.conversationId)!.unreadCount).toBe(2);
    expect(ctx.acked).toHaveLength(2);
  });

  it("non-gdot JSON from an old client is still shown as legacy text (unchanged behaviour)", async () => {
    const ctx = setup();
    ctx.set('{"type":"note","text":"hi"}');
    await ctx.processor.processEnvelope(ctx.env());
    expect(await ctx.messageStore.listByConversation(ctx.conversationId, 10)).toHaveLength(1);
  });
});
