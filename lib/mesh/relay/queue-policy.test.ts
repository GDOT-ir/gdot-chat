import { describe, expect, it } from "vitest";
import { buildRelayQueueItem, planRelayQueueEnqueue, type RelayQueueSummary } from "./queue-policy";

function item(overrides: Partial<RelayQueueSummary> & { envelopeId: string }): RelayQueueSummary {
  return {
    isOwn: false,
    isMedia: false,
    byteSize: 100,
    createdAt: 1000,
    ...overrides,
  };
}

describe("mesh relay queue policy", () => {
  it("never caps or evicts isOwn = true items", () => {
    const existing = [
      item({ envelopeId: "own-1", isOwn: true, byteSize: 500, createdAt: 1 }),
      item({ envelopeId: "own-2", isOwn: true, byteSize: 500, createdAt: 2 }),
    ];
    const res = planRelayQueueEnqueue(
      existing,
      item({ envelopeId: "own-3", isOwn: true, byteSize: 9999, createdAt: 3 }),
      { relayTextMaxBytes: 100, relayMediaMaxBytes: 100 },
    );
    expect(res).toEqual({ accepted: true, evictedIds: [] });

    // Relayed item larger than cap is rejected without evicting own items
    const rejected = planRelayQueueEnqueue(
      existing,
      item({ envelopeId: "rel-big", isOwn: false, byteSize: 101, createdAt: 4 }),
      { relayTextMaxBytes: 100, relayMediaMaxBytes: 100 },
    );
    expect(rejected).toEqual({ accepted: false, evictedIds: [] });
  });

  it("evicts oldest non-own items FIFO by (createdAt, envelopeId) and skips own items and other buckets", () => {
    const existing = [
      item({ envelopeId: "own-old", isOwn: true, isMedia: false, byteSize: 400, createdAt: 1 }),
      item({ envelopeId: "media-old", isOwn: false, isMedia: true, byteSize: 400, createdAt: 2 }),
      item({ envelopeId: "b", isOwn: false, isMedia: false, byteSize: 60, createdAt: 10 }),
      item({ envelopeId: "a", isOwn: false, isMedia: false, byteSize: 60, createdAt: 10 }),
      item({ envelopeId: "c", isOwn: false, isMedia: false, byteSize: 60, createdAt: 20 }),
    ];
    const res = planRelayQueueEnqueue(
      existing,
      item({ envelopeId: "incoming", isOwn: false, isMedia: false, byteSize: 100, createdAt: 30 }),
      { relayTextMaxBytes: 180, relayMediaMaxBytes: 500 },
    );
    // Eligible text non-own bytes = 180; need to free at least 100 -> evict 'a' (60) then 'b' (60)
    expect(res).toEqual({ accepted: true, evictedIds: ["a", "b"] });
  });

  it("treats cap === 0 as unlimited and excludes replacing the same envelopeId", () => {
    const existing = [
      item({ envelopeId: "dup", byteSize: 100, createdAt: 1 }),
      item({ envelopeId: "other", byteSize: 100, createdAt: 2 }),
    ];
    expect(
      planRelayQueueEnqueue(existing, item({ envelopeId: "new", byteSize: 5000 }), {
        relayTextMaxBytes: 0,
        relayMediaMaxBytes: 0,
      }),
    ).toEqual({ accepted: true, evictedIds: [] });

    expect(
      planRelayQueueEnqueue(existing, item({ envelopeId: "dup", byteSize: 100, createdAt: 3 }), {
        relayTextMaxBytes: 200,
        relayMediaMaxBytes: 200,
      }),
    ).toEqual({ accepted: true, evictedIds: [] });
  });

  it("builds a queued MeshRelayQueueItem with accurate byteSize", () => {
    const blob = new Uint8Array([1, 2, 3, 4, 5]);
    const built = buildRelayQueueItem({
      envelopeId: "abc",
      isOwn: true,
      isMedia: false,
      hopCount: 0,
      maxHops: 6,
      expiresAt: 5000,
      createdAt: 1000,
      envelopeBlob: blob,
    });
    expect(built.byteSize).toBe(5);
    expect(built.status).toBe("queued");
    expect(built.isOwn).toBe(true);
  });
});
