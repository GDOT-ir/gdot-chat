/**
 * Phase 2 round 0: decrypting many group messages whose sender key is missing sends at most one
 * "send me your key" request per (group, sender device) every SK_AUTO_REQUEST_MIN_INTERVAL_MS,
 * instead of one per message on every pull. Explicit requests are not throttled. Fresh ids, stores
 * and clock per test.
 */
import { describe, expect, it } from "vitest";

import { bytesToBase64, textToBytes } from "@/lib/crypto/encoding";
import { createSendingSenderKeyState, encryptSenderKey } from "@/lib/crypto/sender-keys";
import { MemoryGroupStore } from "@/lib/db/group-store";
import { MemorySenderKeyStore } from "@/lib/db/sender-key-store";
import { GroupSenderKeyService, SK_AUTO_REQUEST_MIN_INTERVAL_MS } from "@/lib/session/group-sender-key-service";

async function setup() {
  let now = 10_000_000 + Math.floor(Math.random() * 1_000_000);
  const sent: { recipientUserId: string; recipientDeviceId: string; plaintext: string }[] = [];
  const service = new GroupSenderKeyService({
    store: new MemorySenderKeyStore(),
    groupStore: new MemoryGroupStore(),
    groupsApi: {} as never,
    localUserId: crypto.randomUUID(),
    localDeviceId: crypto.randomUUID(),
    distribute: async (m) => void sent.push(m),
    listMemberDevices: async () => [],
    clock: () => now,
  });
  const sending = await createSendingSenderKeyState();
  const wire = async () => bytesToBase64(textToBytes(JSON.stringify((await encryptSenderKey(sending, textToBytes(crypto.randomUUID()))).wire)));
  return {
    service,
    sent,
    wire,
    advance: (ms: number) => {
      now += ms;
    },
  };
}

const settle = () => new Promise((r) => setTimeout(r, 0));

describe("automatic sender-key requests", () => {
  it("one request per sender device per interval, however many messages are held", async () => {
    const t = await setup();
    const groupId = crypto.randomUUID();
    const senderUserId = crypto.randomUUID();
    const devA = crypto.randomUUID();
    const devB = crypto.randomUUID();
    for (let i = 0; i < 6; i++) {
      for (const senderDeviceId of [devA, devB]) {
        expect(await t.service.tryDecryptGroupCiphertext({ groupId, senderUserId, senderDeviceId, ciphertextBase64: await t.wire() })).toBe("missing_key");
      }
    }
    await settle();
    expect(t.sent.map((s) => s.recipientDeviceId).sort()).toEqual([devA, devB].sort());

    t.advance(SK_AUTO_REQUEST_MIN_INTERVAL_MS - 1);
    await t.service.tryDecryptGroupCiphertext({ groupId, senderUserId, senderDeviceId: devA, ciphertextBase64: await t.wire() });
    await settle();
    expect(t.sent).toHaveLength(2);

    t.advance(1);
    await t.service.tryDecryptGroupCiphertext({ groupId, senderUserId, senderDeviceId: devA, ciphertextBase64: await t.wire() });
    await settle();
    expect(t.sent).toHaveLength(3);
    expect(t.sent[2]!.recipientDeviceId).toBe(devA);
  });

  it("another group from the same device gets its own request; explicit requests always go out", async () => {
    const t = await setup();
    const senderUserId = crypto.randomUUID();
    const senderDeviceId = crypto.randomUUID();
    for (const groupId of [crypto.randomUUID(), crypto.randomUUID()]) {
      await t.service.tryDecryptGroupCiphertext({ groupId, senderUserId, senderDeviceId, ciphertextBase64: await t.wire() });
    }
    await settle();
    expect(t.sent).toHaveLength(2);
    const g = crypto.randomUUID();
    await t.service.requestSenderKeyFrom(g, senderUserId, senderDeviceId);
    await t.service.requestSenderKeyFrom(g, senderUserId, senderDeviceId);
    expect(t.sent).toHaveLength(4);
  });
});
