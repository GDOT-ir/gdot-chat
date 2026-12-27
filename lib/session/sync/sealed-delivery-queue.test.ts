import { describe, expect, it, vi } from "vitest";

import type { OutboxEntry } from "@/lib/db/outbox-store";
import type { Conversation } from "@/lib/db/types";
import { PeerSealedQueueManager, type PeerQueueHost } from "./sealed-delivery-queue";

function makeDeferred<T = void>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function makeConv(id: string, peerUserId: string, peerDeviceId: string): Conversation {
  return {
    id,
    peerUserId,
    peerUsername: peerUserId,
    peerDeviceId,
    lastMessagePreview: "",
    lastMessageAt: 1000,
    unreadCount: 0,
  };
}

function makeEntry(id: string, conv: Conversation, createdAt: number): OutboxEntry {
  return {
    clientMessageId: "cm-" + id,
    localMessageId: "lm-" + id,
    conversationId: conv.id,
    peerUserId: conv.peerUserId,
    peerDeviceId: conv.peerDeviceId,
    plaintext: "hello " + id,
    payloadKind: "text",
    status: "waiting_for_peer_key",
    createdAt,
    expiresAt: createdAt + 86_400_000,
    mediaBlobCached: false,
    resendCount: 0,
  };
}

function makeHost(
  convs: Conversation[],
  entriesByConv: Map<string, OutboxEntry[]>,
  sendImpl: (conv: Conversation, entryText: string) => Promise<{ envelopeId: string }>,
  now: number,
): PeerQueueHost {
  const convMap = new Map(convs.map((c) => [c.id, c]));
  return {
    clock: () => now,
    outboxStore: {
      listWaitingForPeerKey: vi.fn(async (convId: string) => [...(entriesByConv.get(convId) ?? [])]),
      listWaitingPeerKeyConversationIds: vi.fn(async () =>
        [...entriesByConv.entries()].filter(([, list]) => list.length > 0).map(([id]) => id),
      ),
      markReceipted: vi.fn(async (clientId: string) => {
        for (const [cid, list] of entriesByConv) {
          entriesByConv.set(cid, list.filter((e) => e.clientMessageId !== clientId));
        }
      }),
    } as never,
    conversationStore: {
      getById: vi.fn(async (id: string) => convMap.get(id) ?? null),
      upsert: vi.fn(async () => undefined),
    } as never,
    messageStore: {
      updateServerEnvelopeId: vi.fn(async () => undefined),
      updateStatus: vi.fn(async () => undefined),
      getByClientId: vi.fn(async () => null),
    } as never,
    getDisappearing: () => null,
    textPlaintext: (text: string) => text,
    encryptAndPost: vi.fn(async (conv: Conversation, plaintext: string) => sendImpl(conv, plaintext)),
  } as unknown as PeerQueueHost;
}

describe("PERF-47 PeerSealedQueueManager.flushWaiting follow-up rerun", () => {
  it("runs a mid-flight force flush immediately after the in-flight pass completes", async () => {
    const now = 1_700_000_000_000;
    const convA = makeConv("conv-a", "user-a", "dev-a");
    const convB = makeConv("conv-b", "user-b", "dev-b");
    const entries = new Map<string, OutboxEntry[]>([
      [convA.id, [makeEntry("a1", convA, now)]],
      [convB.id, [makeEntry("b1", convB, now)]],
    ]);

    const gateA = makeDeferred<void>();
    const startedA = makeDeferred<void>();
    const sent: string[] = [];

    const host = makeHost(
      [convA, convB],
      entries,
      async (conv) => {
        sent.push(conv.id);
        if (conv.id === convA.id) {
          startedA.resolve();
          await gateA.promise;
        }
        return { envelopeId: "env-" + conv.id };
      },
      now,
    );

    const mgr = new PeerSealedQueueManager();
    const p1 = mgr.flushWaiting(host, convA.id);
    await startedA.promise;

    const p2 = mgr.flushWaiting(host, convB.id, { force: true });
    gateA.resolve();

    const [r1, r2] = await Promise.all([p1, p2]);
    expect(sent).toEqual([convA.id, convB.id]);
    expect(r1).toEqual({ flushed: 2, waiting: 0 });
    expect(r2).toEqual({ flushed: 2, waiting: 0 });
  });

  it("runs a mid-flight deviceId (dk-arrival) flush immediately with zero 30s stall", async () => {
    const now = 1_700_000_000_000;
    const convA = makeConv("conv-a", "user-a", "dev-a");
    const convB = makeConv("conv-b", "user-b", "dev-b");
    const entries = new Map<string, OutboxEntry[]>([
      [convA.id, [makeEntry("a1", convA, now)]],
      [convB.id, [makeEntry("b1", convB, now)]],
    ]);

    const gateA = makeDeferred<void>();
    const startedA = makeDeferred<void>();
    const sent: string[] = [];

    const host = makeHost(
      [convA, convB],
      entries,
      async (conv) => {
        sent.push(conv.id);
        if (conv.id === convA.id) {
          startedA.resolve();
          await gateA.promise;
        }
        return { envelopeId: "env-" + conv.id };
      },
      now,
    );

    const mgr = new PeerSealedQueueManager();
    const p1 = mgr.flushWaiting(host, convA.id);
    await startedA.promise;

    const p2 = mgr.flushWaiting(host, undefined, { deviceId: "dev-b" });
    gateA.resolve();

    const [r1, r2] = await Promise.all([p1, p2]);
    expect(sent).toEqual([convA.id, convB.id]);
    expect(r1).toEqual({ flushed: 2, waiting: 0 });
    expect(r2).toEqual({ flushed: 2, waiting: 0 });
  });
});
