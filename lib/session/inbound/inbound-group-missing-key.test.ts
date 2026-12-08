/**
 * Phase 2 round 0: a group envelope whose sender key has not arrived stays on the server (no ack)
 * and is retried — but only for GROUP_MISSING_KEY_MAX_HOLD_MS; then it is acked and dropped so it
 * is not re-fetched on every pull forever. A later successful decrypt clears the attempt record.
 * Every test builds its own ids, stores and clock.
 */
import { describe, expect, it } from "vitest";

import { bytesToBase64 } from "@/lib/crypto/encoding";
import { MemoryEnvelopeAttemptStore, MemorySessionResetCooldownStore } from "@/lib/db/envelope-attempt-store";
import { MemoryEnvelopeQuarantineStore } from "@/lib/db/envelope-quarantine-store";
import { MemoryGroupStore } from "@/lib/db/group-store";
import { MemoryConversationStore, MemoryMessageStore, MemoryReactionStore } from "@/lib/test/memory-stores";

import { GROUP_MISSING_KEY_MAX_HOLD_MS } from "./constants";
import { InboundEnvelopeProcessor } from "./inbound-envelope-processor";

function setup(start = 1_000_000 + Math.floor(Math.random() * 1_000_000)) {
  let now = start;
  let result: { text: string } | "missing_key" | "failed" = "missing_key";
  const acked: string[] = [];
  const failures: { envelopeId: string; errorClass: string; errorName: string }[] = [];
  const attemptStore = new MemoryEnvelopeAttemptStore();
  const processor = new InboundEnvelopeProcessor({
    messagesApi: { ack: async (id: string) => void acked.push(id) } as never,
    signalService: { getIdentityTrust: async () => ({ keyChanged: false, verified: false, hasRemote: true }) } as never,
    messageStore: new MemoryMessageStore(),
    conversationStore: new MemoryConversationStore(),
    reactionStore: new MemoryReactionStore(),
    quarantineStore: new MemoryEnvelopeQuarantineStore(),
    attemptStore,
    sessionResetApi: { request: async () => undefined } as never,
    sessionResetCooldown: new MemorySessionResetCooldownStore(),
    mediaTransfer: null,
    isDbReady: () => true,
    clock: () => now,
    groupStore: new MemoryGroupStore(),
    localUserId: () => crypto.randomUUID(),
    decryptGroupCiphertext: async () => result,
    logFailure: (e) => void failures.push(e),
  });
  const env = {
    id: crypto.randomUUID(),
    senderUserId: crypto.randomUUID(),
    senderDeviceId: crypto.randomUUID(),
    messageType: 4,
    groupId: crypto.randomUUID(),
    ciphertextBase64: bytesToBase64(crypto.getRandomValues(new Uint8Array(16))),
    createdAt: new Date(start).toISOString(),
  };
  return {
    processor,
    env,
    acked,
    failures,
    attemptStore,
    advance: (ms: number) => {
      now += ms;
    },
    setResult: (r: typeof result) => {
      result = r;
    },
  };
}

describe("group envelope with a missing sender key", () => {
  it("is held (not acked) on every pull inside the hold window", async () => {
    const t = setup();
    for (let i = 0; i < 12; i++) {
      await t.processor.processEnvelope(t.env as never);
      t.advance(Math.floor(GROUP_MISSING_KEY_MAX_HOLD_MS / 20));
    }
    expect(t.acked).toEqual([]);
    expect((await t.attemptStore.get(t.env.id))?.attemptCount).toBe(12);
  });

  it("is acked and dropped once held longer than GROUP_MISSING_KEY_MAX_HOLD_MS", async () => {
    const t = setup();
    await t.processor.processEnvelope(t.env as never);
    t.advance(GROUP_MISSING_KEY_MAX_HOLD_MS - 1);
    await t.processor.processEnvelope(t.env as never);
    expect(t.acked).toEqual([]);
    t.advance(1);
    await t.processor.processEnvelope(t.env as never);
    expect(t.acked).toEqual([t.env.id]);
    expect(t.failures).toContainEqual({ envelopeId: t.env.id, errorClass: "permanent", errorName: "missing_key" });
    expect(await t.attemptStore.get(t.env.id)).toBeNull();
  });

  it("a key that arrives later clears the attempt record", async () => {
    const t = setup();
    await t.processor.processEnvelope(t.env as never);
    expect(await t.attemptStore.get(t.env.id)).not.toBeNull();
    t.setResult({ text: `hello ${crypto.randomUUID()}` });
    await t.processor.processEnvelope(t.env as never).catch(() => undefined);
    expect(await t.attemptStore.get(t.env.id)).toBeNull();
  });
});
