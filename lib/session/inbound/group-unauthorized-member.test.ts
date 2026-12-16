/**
 * A group envelope from a server-only (quarantined) member is not decrypted and is not stored
 * as a normal message. The chat gets one warning line.
 */
import { describe, expect, it } from "vitest";

import { bytesToBase64 } from "@/lib/crypto/encoding";
import { MemoryEnvelopeAttemptStore, MemorySessionResetCooldownStore } from "@/lib/db/envelope-attempt-store";
import { MemoryEnvelopeQuarantineStore } from "@/lib/db/envelope-quarantine-store";
import { MemoryGroupStore } from "@/lib/db/group-store";
import { UNAUTHORIZED_MEMBER_TEXT } from "@/lib/identity/group-membership";
import { MemoryConversationStore, MemoryMessageStore, MemoryReactionStore } from "@/lib/test/memory-stores";

import { InboundEnvelopeProcessor } from "./inbound-envelope-processor";

describe("quarantined group sender", () => {
  it("stores a warning and does not keep the plaintext", async () => {
    const groupId = crypto.randomUUID();
    const sender = crypto.randomUUID();
    const groupStore = new MemoryGroupStore();
    await groupStore.upsertGroup({
      id: groupId,
      encryptedMetadata: null,
      createdByUserId: crypto.randomUUID(),
      createdAt: 1,
      myRole: "member",
      lastMessagePreview: "",
      lastMessageAt: 0,
      unreadCount: 0,
      membershipConfirmed: true,
      membershipEpoch: 1,
    });
    await groupStore.upsertMember({
      groupId,
      userId: sender,
      username: "ghost",
      role: "member",
      joinedAt: 1,
      leftAt: null,
      authState: "quarantine",
      reviewState: "pending",
    });
    const messages = new MemoryMessageStore();
    let decrypted = 0;
    const acked: string[] = [];
    const processor = new InboundEnvelopeProcessor({
      messagesApi: { ack: async (id: string) => void acked.push(id) } as never,
      signalService: { getIdentityTrust: async () => ({ keyChanged: false, verified: false, hasRemote: true }) } as never,
      messageStore: messages,
      conversationStore: new MemoryConversationStore(),
      reactionStore: new MemoryReactionStore(),
      quarantineStore: new MemoryEnvelopeQuarantineStore(),
      attemptStore: new MemoryEnvelopeAttemptStore(),
      sessionResetApi: { request: async () => undefined } as never,
      sessionResetCooldown: new MemorySessionResetCooldownStore(),
      mediaTransfer: null,
      isDbReady: () => true,
      groupStore,
      localUserId: () => crypto.randomUUID(),
      decryptGroupCiphertext: async () => {
        decrypted += 1;
        return { text: "secret from the ghost" };
      },
    });
    const env = {
      id: crypto.randomUUID(),
      senderUserId: sender,
      senderDeviceId: crypto.randomUUID(),
      messageType: 4,
      groupId,
      ciphertextBase64: bytesToBase64(crypto.getRandomValues(new Uint8Array(8))),
      createdAt: new Date().toISOString(),
    };
    await processor.processEnvelope(env as never);
    await processor.processEnvelope(env as never);
    expect(decrypted).toBe(0);
    expect(acked).toEqual([env.id, env.id]);
    const rows = await messages.listByConversation(groupId, 50);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.plaintext).toBe(UNAUTHORIZED_MEMBER_TEXT);
    expect(rows[0]?.plaintext).not.toContain("secret");
    expect(rows[0]?.senderDeviceId).toBe("system");
  });
});
