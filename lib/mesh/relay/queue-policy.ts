/**
 * Pure relay queue item builder and FIFO eviction planner.
 * Mirrors the exact SQLite rule in lib/db/mesh-relay-store.ts:
 *   - isOwn === true (is_own = 1) items are NEVER capped and NEVER evicted.
 *   - cap === 0 means unlimited for that bucket (text vs media).
 *   - Non-own items larger than cap are rejected without evicting anything.
 *   - FIFO eviction removes oldest non-own items in the same media/text bucket
 *     ordered by (createdAt ASC, envelopeId ASC).
 */
import type {
  MeshRelayEnqueueCaps,
  MeshRelayEnqueueResult,
  MeshRelayQueueItem,
} from "../../db/mesh-relay-store";

export interface RelayQueueSummary {
  envelopeId: string;
  isOwn: boolean;
  isMedia: boolean;
  byteSize: number;
  createdAt: number;
}

/**
 * Pure FIFO eviction planner matching MeshRelayStore.enqueue().
 * Returns whether the incoming item is accepted and which non-own envelope IDs must be evicted.
 */
export function planRelayQueueEnqueue(
  existing: readonly RelayQueueSummary[],
  incoming: RelayQueueSummary,
  caps: MeshRelayEnqueueCaps,
): MeshRelayEnqueueResult {
  const evictedIds: string[] = [];
  const cap = incoming.isMedia ? caps.relayMediaMaxBytes : caps.relayTextMaxBytes;

  // Own outgoing messages (is_own = 1) are never capped or evicted; cap === 0 means unlimited.
  if (incoming.isOwn || cap <= 0) {
    return { accepted: true, evictedIds };
  }

  if (incoming.byteSize > cap) {
    return { accepted: false, evictedIds };
  }

  const eligible = existing.filter(
    (item) =>
      !item.isOwn &&
      item.isMedia === incoming.isMedia &&
      item.envelopeId !== incoming.envelopeId,
  );

  let currentBytes = 0;
  for (const item of eligible) currentBytes += item.byteSize;

  if (currentBytes + incoming.byteSize > cap) {
    const fifo = [...eligible].sort((a, b) => {
      if (a.createdAt !== b.createdAt) return a.createdAt - b.createdAt;
      if (a.envelopeId < b.envelopeId) return -1;
      if (a.envelopeId > b.envelopeId) return 1;
      return 0;
    });

    for (const candidate of fifo) {
      if (currentBytes + incoming.byteSize <= cap) break;
      evictedIds.push(candidate.envelopeId);
      currentBytes -= candidate.byteSize;
    }
  }

  return { accepted: true, evictedIds };
}

/** Pure builder for a queued mesh envelope record (own or relayed). */
export function buildRelayQueueItem(params: {
  envelopeId: string;
  isOwn: boolean;
  isMedia: boolean;
  hopCount: number;
  maxHops: number;
  expiresAt: number;
  createdAt: number;
  envelopeBlob: Uint8Array;
}): MeshRelayQueueItem {
  return {
    envelopeId: params.envelopeId,
    isOwn: params.isOwn,
    isMedia: params.isMedia,
    byteSize: params.envelopeBlob.byteLength,
    hopCount: params.hopCount,
    maxHops: params.maxHops,
    expiresAt: params.expiresAt,
    createdAt: params.createdAt,
    envelopeBlob: params.envelopeBlob,
    status: "queued",
  };
}
