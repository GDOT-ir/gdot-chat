/**
 * Pure seen-envelope tracking, per-peer sent tracking, and message dedup decisions.
 */

/** Tracks which envelope IDs have already been sent to (or received from) each peer. */
export class SentToPeerTracker {
  private readonly sent = new Map<string, Set<string>>();

  has(peerId: string, envelopeIdHex: string): boolean {
    return this.sent.get(peerId)?.has(envelopeIdHex) ?? false;
  }

  mark(peerId: string, envelopeIdHex: string): void {
    let set = this.sent.get(peerId);
    if (!set) {
      set = new Set();
      this.sent.set(peerId, set);
    }
    set.add(envelopeIdHex);
  }

  filterUnsent<T extends { envelopeId: string }>(peerId: string, items: readonly T[]): T[] {
    const alreadySent = this.sent.get(peerId);
    if (!alreadySent || alreadySent.size === 0) return [...items];
    return items.filter((item) => !alreadySent.has(item.envelopeId));
  }

  clearPeer(peerId: string): void {
    this.sent.delete(peerId);
  }

  clearAll(): void {
    this.sent.clear();
  }
}

/** Pure in-memory expiry-aware seen-envelope set for deterministic relay checks and tests. */
export class InMemorySeenTracker {
  private readonly entries = new Map<string, number>();

  hasSeen(envelopeIdHex: string, nowMs?: number): boolean {
    const expiresAt = this.entries.get(envelopeIdHex);
    if (expiresAt === undefined) return false;
    if (nowMs !== undefined && expiresAt <= nowMs) {
      this.entries.delete(envelopeIdHex);
      return false;
    }
    return true;
  }

  markSeen(envelopeIdHex: string, expiresAtMs: number): void {
    this.entries.set(envelopeIdHex, expiresAtMs);
  }

  purgeExpired(nowMs: number): number {
    let removed = 0;
    for (const [id, expiresAt] of this.entries.entries()) {
      if (expiresAt <= nowMs) {
        this.entries.delete(id);
        removed++;
      }
    }
    return removed;
  }

  size(): number {
    return this.entries.size;
  }
}

/** Pure dedup/tombstone gate for inbound decrypted mesh text payloads. */
export function shouldSkipIncomingMessage(params: {
  alreadyStored: boolean;
  tombstoned: boolean;
}): { skip: boolean; reason?: "duplicate" | "tombstoned" } {
  if (params.alreadyStored) return { skip: true, reason: "duplicate" };
  if (params.tombstoned) return { skip: true, reason: "tombstoned" };
  return { skip: false };
}
