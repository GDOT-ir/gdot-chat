/**
 * Phase 3 round 1 — the inbound side of own-device sync (unit level, memory stores, fake crypto
 * that "decrypts" to the bytes it was given). Every test makes its own users, devices and chats.
 *
 *  - a sent transcript from our OTHER device becomes an outgoing message (no badge), and opens the
 *    chat if it was started elsewhere;
 *  - sync messages from a contact, from this very device, or malformed ones are consumed and dropped;
 *  - a read notice marks messages read with the real read time, clears the badge and starts the
 *    disappearing clock; a notice that arrives before its message is applied when it lands.
 */
import { randomUUID } from "node:crypto";

import { describe, expect, it, vi } from "vitest";

import { bytesToBase64 } from "@/lib/crypto/encoding";
import { MemoryEnvelopeAttemptStore, MemorySessionResetCooldownStore } from "@/lib/db/envelope-attempt-store";
import { MemoryEnvelopeQuarantineStore } from "@/lib/db/envelope-quarantine-store";
import { MemoryOwnSyncStore } from "@/lib/db/own-sync-store";
import { serializeReadSync, serializeSentTranscript } from "@/lib/protocol/own-sync";
import { serializeReceiptPayload, serializeTextPayload } from "@/lib/protocol/payload";
import { InboundEnvelopeProcessor } from "@/lib/session/inbound/inbound-envelope-processor";
import { MemoryConversationStore, MemoryMessageStore, MemoryReactionStore } from "@/lib/test/memory-stores";

function setup() {
  let now = 1_800_000_000_000;
  const self = randomUUID();
  const thisDevice = randomUUID();
  const otherOwnDevice = randomUUID();
  const contact = randomUUID();
  const contactDevice = randomUUID();
  const messageStore = new MemoryMessageStore();
  const conversationStore = new MemoryConversationStore();
  const ownSyncStore = new MemoryOwnSyncStore(() => messageStore.messages.values());
  const acked: string[] = [];
  const readChanged: string[][] = [];
  const displayed: { ids: string[]; at?: number }[] = [];
  const disappearing = {
    markDisplayed: vi.fn(async (ids: string[], at?: number) => {
      displayed.push({ ids, at });
      return ids.length;
    }),
    trackOutgoing: vi.fn(async () => undefined),
    trackIncoming: vi.fn(async () => undefined),
    isGone: vi.fn(async () => false),
    ttlFor: vi.fn(async () => 0),
  };
  const processor = new InboundEnvelopeProcessor({
    messagesApi: { ack: async (id: string) => void acked.push(id) } as never,
    signalService: {
      decryptIncoming: async (_u: string, _d: string, _t: number, ct: Uint8Array) => new TextDecoder().decode(ct),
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
    isDbReady: () => true,
    clock: () => now,
    localUserId: () => self,
    localDeviceId: async () => thisDevice,
    ownSyncStore,
    disappearing: disappearing as never,
    resolvePeerDeviceId: async (u: string) => (u === contact ? contactDevice : null),
    resolveUsername: async (u: string) => (u === contact ? "carol" : null),
    onReadStateChanged: (ids: string[]) => void readChanged.push(ids),
  } as never);

  const env = (from: { user: string; device: string }, plaintext: string) => ({
    id: randomUUID(),
    senderUserId: from.user,
    senderDeviceId: from.device,
    messageType: 2,
    ciphertextBase64: bytesToBase64(new TextEncoder().encode(plaintext)),
    createdAt: new Date(now).toISOString(),
  });
  const own = { user: self, device: otherOwnDevice };
  const me = { user: self, device: thisDevice };
  const them = { user: contact, device: contactDevice };
  return {
    processor,
    messageStore,
    conversationStore,
    ownSyncStore,
    acked,
    readChanged,
    displayed,
    contact,
    own,
    me,
    them,
    env,
    get now() {
      return now;
    },
    advance: (ms: number) => {
      now += ms;
    },
    async seedChat(unread = 0) {
      const id = randomUUID();
      await conversationStore.upsert({
        id,
        peerUserId: contact,
        peerUsername: "carol",
        peerDeviceId: contactDevice,
        lastMessagePreview: "",
        lastMessageAt: 0,
        unreadCount: unread,
      });
      return id;
    },
    all: () => [...messageStore.messages.values()],
  };
}

describe("own-device sync — inbound", () => {
  it("a transcript from our other device opens the chat and stores OUR message (no badge)", async () => {
    const t = setup();
    const clientId = randomUUID();
    const text = "sent elsewhere " + randomUUID();
    const e = t.env(t.own, serializeSentTranscript({ to: t.contact, ts: t.now - 1000, inner: serializeTextPayload(text, clientId) }));
    await t.processor.processEnvelope(e);
    expect(t.acked).toContain(e.id);
    const conv = await t.conversationStore.getByPeer(t.contact);
    expect(conv?.peerUsername).toBe("carol");
    expect(conv?.unreadCount).toBe(0);
    expect(conv?.lastMessagePreview).toContain("sent elsewhere");
    const [m] = t.all();
    expect(m).toMatchObject({ direction: "outgoing", plaintext: text, clientId, conversationId: conv!.id, status: "sent" });
    expect(m!.createdAt).toBe(t.now - 1000);

    // The same transcript again (a resend) adds nothing.
    const again = t.env(t.own, serializeSentTranscript({ to: t.contact, ts: t.now, inner: serializeTextPayload(text, clientId) }));
    await t.processor.processEnvelope(again);
    expect(t.all()).toHaveLength(1);
  });

  it("drops sync messages from a contact, from this same device, and malformed ones", async () => {
    const t = setup();
    await t.seedChat();
    const inner = serializeTextPayload("fake " + randomUUID(), randomUUID());
    const forged = t.env(t.them, serializeSentTranscript({ to: t.contact, ts: t.now, inner }));
    const loop = t.env(t.me, serializeSentTranscript({ to: t.contact, ts: t.now, inner }));
    const junk = t.env(t.own, JSON.stringify({ v: 1, t: "sync_sent", to: "x", ts: 1, inner }));
    const wrapsReceipt = t.env(
      t.own,
      serializeSentTranscript({ to: t.contact, ts: t.now, inner: serializeReceiptPayload([randomUUID()], { kind: "delivered" }) }),
    );
    for (const e of [forged, loop, junk, wrapsReceipt]) await t.processor.processEnvelope(e);
    expect(t.acked).toEqual(expect.arrayContaining([forged.id, loop.id, junk.id, wrapsReceipt.id]));
    expect(t.all()).toHaveLength(0);
  });

  it("a read notice from our other device clears the badge and starts the timer at the real read time", async () => {
    const t = setup();
    const chat = await t.seedChat();
    const ids = [randomUUID(), randomUUID(), randomUUID()];
    for (const id of ids) await t.processor.processEnvelope(t.env(t.them, serializeTextPayload("hi " + id, id)));
    expect((await t.conversationStore.getById(chat))?.unreadCount).toBe(3);

    const readAt = t.now + 10;
    t.advance(60_000);
    const notice = t.env(t.own, serializeReadSync(ids.slice(0, 2).map((m) => ({ c: t.contact, s: t.contact, m, a: readAt }))));
    await t.processor.processEnvelope(notice);
    expect(t.acked).toContain(notice.id);
    expect((await t.conversationStore.getById(chat))?.unreadCount).toBe(1);
    expect(t.displayed.at(-1)).toEqual({ ids: expect.any(Array), at: readAt });
    expect(t.displayed.at(-1)!.ids).toHaveLength(2);
    expect(t.readChanged.flat()).toContain(chat);

    // Idempotent: the same notice again changes nothing.
    t.readChanged.length = 0;
    await t.processor.processEnvelope(t.env(t.own, serializeReadSync(ids.slice(0, 2).map((m) => ({ c: t.contact, m, a: readAt })))));
    expect((await t.conversationStore.getById(chat))?.unreadCount).toBe(1);
    expect(t.readChanged).toHaveLength(0);
  });

  it("ignores read items that point at another chat or another sender", async () => {
    const t = setup();
    const chat = await t.seedChat();
    const id = randomUUID();
    await t.processor.processEnvelope(t.env(t.them, serializeTextPayload("x", id)));
    await t.processor.processEnvelope(t.env(t.own, serializeReadSync([{ c: randomUUID(), m: id, a: t.now }])));
    await t.processor.processEnvelope(t.env(t.own, serializeReadSync([{ c: t.contact, s: randomUUID(), m: id, a: t.now }])));
    expect((await t.conversationStore.getById(chat))?.unreadCount).toBe(1);
  });

  it("a read notice that arrives before its message is applied when the message lands", async () => {
    const t = setup();
    const chat = await t.seedChat();
    const id = randomUUID();
    const readAt = t.now + 5;
    await t.processor.processEnvelope(t.env(t.own, serializeReadSync([{ c: t.contact, s: t.contact, m: id, a: readAt }])));
    expect(t.all()).toHaveLength(0);
    t.advance(1_000);
    await t.processor.processEnvelope(t.env(t.them, serializeTextPayload("late " + id, id)));
    const msg = t.all().find((m) => m.clientId === id)!;
    expect(await t.ownSyncStore.isRead(msg.id)).toBe(true);
    expect((await t.conversationStore.getById(chat))?.unreadCount).toBe(0);
    // Read time is never before the message existed here.
    expect(t.displayed.at(-1)?.at).toBe(msg.createdAt);
  });

  it("applyReads (reading on this device) is idempotent and recomputes the badge", async () => {
    const t = setup();
    const chat = await t.seedChat();
    const ids = [randomUUID(), randomUUID()];
    for (const id of ids) await t.processor.processEnvelope(t.env(t.them, serializeTextPayload("m", id)));
    const msgs = t.all();
    const fresh = await t.processor.applyReads(msgs.map((m) => ({ message: m, readAtMs: t.now })), { isGroup: false });
    expect(fresh).toHaveLength(2);
    expect((await t.conversationStore.getById(chat))?.unreadCount).toBe(0);
    expect(await t.processor.applyReads(msgs.map((m) => ({ message: m, readAtMs: t.now })), { isGroup: false })).toHaveLength(0);
  });
});
