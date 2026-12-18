/**
 * Phase 2 round 0 (server E2E): group messages encrypted with a sender key that never reaches the
 * reader stay on the real server and are retried, the reader asks the sender for its key at most
 * once per interval (not once per message per pull), and after GROUP_MISSING_KEY_MAX_HOLD_MS they
 * are acked and dropped. Fresh accounts and group per test; the reader's inbox clock is a local
 * variable so the hold window can be aged without touching the server clock.
 */
import { describe, expect, it } from "vitest";

import { bytesToBase64, textToBytes } from "@/lib/crypto/encoding";
import { SENDER_KEY_MESSAGE_TYPE } from "@/lib/crypto/sender-keys";
import { GROUP_MISSING_KEY_MAX_HOLD_MS } from "@/lib/session/inbound/constants";
import { SK_AUTO_REQUEST_MIN_INTERVAL_MS } from "@/lib/session/group-sender-key-service";
import { createClientStack, pumpAll, type ClientStack } from "@/lib/test/server-e2e/client-stack";

const T = 120_000;

async function syncedGroup(creator: ClientStack, members: ClientStack[]) {
  const group = await creator.groupsApi.create({ memberUserIds: members.map((m) => m.userId) });
  await creator.groupSyncService.syncGroup(group.id, group);
  for (const m of members) await m.syncService.syncGroups();
  await pumpAll([creator, ...members]);
  return group.id;
}

const settle = () => new Promise((r) => setTimeout(r, 50));

describe("group envelopes with a sender key that never arrives (server E2E)", () => {
  it(
    "held on the server, one key request per interval, dropped after the hold window",
    async () => {
      let readerNow = Date.now();
      const sender = await createClientStack("mkSender");
      const reader = await createClientStack("mkReader", { inboxClock: () => readerNow });
      const groupId = await syncedGroup(sender, [reader]);

      // The sender posts 4 group messages under a libsignal Sender Key it never distributes.
      const ghostDistributionId = crypto.randomUUID();
      const senderAddr = { name: sender.deviceId, deviceId: 1 };
      await sender.engine.provider.createSenderKeyDistributionMessage(
        sender.engine.stores,
        senderAddr,
        ghostDistributionId,
      );
      for (let i = 0; i < 4; i++) {
        const ct = await sender.engine.provider.groupEncrypt(
          sender.engine.stores,
          senderAddr,
          ghostDistributionId,
          textToBytes(`ghost-${crypto.randomUUID()}`),
        );
        await sender.groupsApi.send(groupId, {
          messageType: SENDER_KEY_MESSAGE_TYPE,
          ciphertextBase64: bytesToBase64(ct.body),
        });
      }
      const ghostPending = async () =>
        (await reader.messagesApi.getPending()).filter((e) => e.groupId === groupId && e.messageType === SENDER_KEY_MESSAGE_TYPE).length;
      expect(await ghostPending()).toBe(4);

      const requestsAtSender = () =>
        sender.controlLog.filter((c) => c.ctx.senderUserId === reader.userId && "kind" in c.outcome && c.outcome.kind === "request").length;
      const before = requestsAtSender();

      // Three pulls inside the throttle window: still held, a single request reaches the sender.
      for (let i = 0; i < 3; i++) {
        await reader.syncService.pullPending();
        await settle();
      }
      expect(await ghostPending()).toBe(4);
      await sender.syncService.pullPending();
      expect(requestsAtSender() - before).toBe(1);

      // Next interval: one more request (the sender's real key still does not open these).
      readerNow += SK_AUTO_REQUEST_MIN_INTERVAL_MS;
      await reader.syncService.pullPending();
      await settle();
      await sender.syncService.pullPending();
      await reader.syncService.pullPending();
      expect(requestsAtSender() - before).toBe(2);
      expect(await ghostPending()).toBe(4);
      expect(reader.groupTexts(groupId).some((t) => t.startsWith("ghost-"))).toBe(false);

      // Past the hold window: acked and gone from the server.
      readerNow += GROUP_MISSING_KEY_MAX_HOLD_MS;
      await reader.syncService.pullPending();
      expect(await ghostPending()).toBe(0);

      // The group itself still works.
      const ok = `ok-${crypto.randomUUID()}`;
      await sender.syncService.sendGroupOutgoing(groupId, ok);
      await pumpAll([sender, reader]);
      expect(reader.groupTexts(groupId)).toContain(ok);
    },
    T,
  );
});
