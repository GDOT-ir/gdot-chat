import { describe, expect, it } from "vitest";

import { bytesToBase64, bytesToText } from "@/lib/crypto/encoding";
import { MemoryGroupStore } from "@/lib/db/group-store";
import {
  MemoryEnvelopeAttemptStore,
  MemorySessionResetCooldownStore,
} from "@/lib/db/envelope-attempt-store";
import { MemoryEnvelopeQuarantineStore } from "@/lib/db/envelope-quarantine-store";
import { serializeTextPayload } from "@/lib/protocol/payload";
import type { ControlPlaintextContext } from "@/lib/session/group-sender-key-service";
import {
  MemoryConversationStore,
  MemoryMessageStore,
  MemoryReactionStore,
} from "@/lib/test/memory-stores";

import {
  InboundEnvelopeProcessor,
  PREDECRYPTED_QUARANTINE_MESSAGE_TYPE,
} from "./inbound-envelope-processor";

const SKD_MARKER = "sender_key_distribution";

async function setup() {
  const me = crypto.randomUUID();
  const coMember = crypto.randomUUID();
  const stranger = crypto.randomUUID();
  const groupId = crypto.randomUUID();
  const groupStore = new MemoryGroupStore();
  await groupStore.upsertGroup({
    id: groupId,
    encryptedMetadata: null,
    createdByUserId: coMember,
    createdAt: 1,
    myRole: "member",
    lastMessagePreview: "",
    lastMessageAt: 0,
    unreadCount: 0,
  });
  for (const u of [me, coMember]) {
    await groupStore.upsertMember({
      groupId,
      userId: u,
      username: u.slice(0, 6),
      role: "member",
      joinedAt: 1,
      leftAt: null,
    });
  }
  const conversationStore = new MemoryConversationStore();
  const quarantineStore = new MemoryEnvelopeQuarantineStore();
  const acked: string[] = [];
  const ingested: { plaintext: string; ctx: ControlPlaintextContext }[] = [];
  const decrypted: string[] = [];
  let nextPlaintext = "";
  const processor = new InboundEnvelopeProcessor({
    messagesApi: { ack: async (id: string) => void acked.push(id) } as never,
    signalService: {
      decryptIncoming: async (userId: string) => {
        decrypted.push(userId);
        return nextPlaintext;
      },
      getIdentityTrust: async () => ({ keyChanged: false, verified: false, hasRemote: true }),
    } as never,
    messageStore: new MemoryMessageStore(),
    conversationStore,
    reactionStore: new MemoryReactionStore(),
    quarantineStore,
    attemptStore: new MemoryEnvelopeAttemptStore(),
    sessionResetApi: { request: async () => undefined } as never,
    sessionResetCooldown: new MemorySessionResetCooldownStore(),
    mediaTransfer: null,
    isDbReady: () => true,
    clock: () => 5_000_000,
    groupStore,
    localUserId: () => me,
    decryptGroupCiphertext: async () => ({ text: nextPlaintext }),
    ingestSenderKeyDistribution: async (plaintext, ctx) => {
      ingested.push({ plaintext, ctx });
      return plaintext.includes(SKD_MARKER);
    },
  });
  const env = (over: Partial<{ senderUserId: string; senderDeviceId: string; groupId: string; messageType: number }>) => ({
    id: crypto.randomUUID(),
    senderUserId: over.senderUserId ?? coMember,
    senderDeviceId: over.senderDeviceId ?? crypto.randomUUID(),
    messageType: over.messageType ?? 2,
    groupId: over.groupId,
    ciphertextBase64: bytesToBase64(new Uint8Array([9, 9, 9])),
    createdAt: new Date(5_000_000).toISOString(),
  });
  return {
    me,
    coMember,
    stranger,
    groupId,
    processor,
    conversationStore,
    quarantineStore,
    acked,
    ingested,
    decrypted,
    env,
    setPlaintext: (p: string) => {
      nextPlaintext = p;
    },
  };
}

describe("Inbound: authenticated sender context for group control (SEC-01/BUG-01)", () => {
  it("1:1 from a contact passes the Signal session peer and channel=direct", async () => {
    const t = await setup();
    const deviceId = crypto.randomUUID();
    await t.conversationStore.upsert({
      id: crypto.randomUUID(),
      peerUserId: t.coMember,
      peerUsername: "co",
      peerDeviceId: deviceId,
      lastMessagePreview: "",
      lastMessageAt: 0,
      unreadCount: 0,
    });
    t.setPlaintext(`{"t":"${SKD_MARKER}"}`);
    const e = t.env({ senderDeviceId: deviceId });
    await t.processor.processEnvelope(e as never);
    expect(t.ingested.at(-1)!.ctx).toEqual({
      senderUserId: t.coMember,
      senderDeviceId: deviceId,
      channel: "direct",
    });
    expect(t.acked).toContain(e.id);
  });

  it("group fan-out passes channel=group with the server-attested sender", async () => {
    const t = await setup();
    t.setPlaintext(`{"t":"${SKD_MARKER}"}`);
    const e = t.env({ groupId: t.groupId, messageType: 4 });
    await t.processor.processEnvelope(e as never);
    expect(t.ingested.at(-1)!.ctx).toMatchObject({
      senderUserId: t.coMember,
      senderDeviceId: e.senderDeviceId,
      channel: "group",
    });
  });

  it("non-contact group co-member: control is decrypted and ingested (not quarantined)", async () => {
    const t = await setup();
    t.setPlaintext(`{"t":"${SKD_MARKER}"}`);
    const e = t.env({});
    await t.processor.processEnvelope(e as never);
    expect(t.decrypted).toEqual([t.coMember]);
    expect(t.ingested.at(-1)!.ctx).toEqual({
      senderUserId: t.coMember,
      senderDeviceId: e.senderDeviceId,
      channel: "direct",
    });
    expect(await t.quarantineStore.listPendingMessageRequests()).toHaveLength(0);
    expect(t.acked).toContain(e.id);
  });

  it("non-contact co-member sending ordinary text still becomes a message request", async () => {
    const t = await setup();
    const text = serializeTextPayload(`hi-${crypto.randomUUID()}`);
    t.setPlaintext(text);
    const e = t.env({});
    await t.processor.processEnvelope(e as never);
    const pending = await t.quarantineStore.listPendingMessageRequests();
    expect(pending).toHaveLength(1);
    expect(pending[0]!.messageType).toBe(PREDECRYPTED_QUARANTINE_MESSAGE_TYPE);
    expect(bytesToText(pending[0]!.ciphertext)).toBe(text);
  });

  it("stranger (no shared group) is quarantined without decrypting", async () => {
    const t = await setup();
    t.setPlaintext(`{"t":"${SKD_MARKER}"}`);
    const e = t.env({ senderUserId: t.stranger });
    await t.processor.processEnvelope(e as never);
    expect(t.decrypted).toHaveLength(0);
    expect(t.ingested).toHaveLength(0);
    expect(await t.quarantineStore.listPendingMessageRequests()).toHaveLength(1);
  });
});
