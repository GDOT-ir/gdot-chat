/**
 * Phase 2 round 6 — storage of disappearing-message state: per-conversation timers, the expiry
 * of each disappearing message, and tombstones of messages that already disappeared.
 * SQL implementation (SQLCipher, migration 017) and an in-memory one with the same behaviour.
 */
import type { IDatabase } from "@/lib/db/database-types";
import type { MessageDirection } from "@/lib/db/types";

import { incomingExpiresAt, type TimerState } from "./timer-policy";

export type ExpiryEntry = {
  messageId: string;
  conversationId: string;
  isGroup: boolean;
  direction: MessageDirection;
  ttlSec: number;
  expiresAtMs: number;
  /** Incoming only: when first displayed (the clock starts then). */
  displayedAtMs?: number;
};

export interface IDisappearingStore {
  getTimer(conversationId: string): Promise<TimerState | null>;
  setTimer(conversationId: string, state: TimerState): Promise<void>;
  track(entry: ExpiryEntry): Promise<void>;
  get(messageId: string): Promise<ExpiryEntry | null>;
  /** Start the clock of incoming messages not displayed yet; returns the entries that changed. */
  markDisplayed(messageIds: string[], atMs: number, receivedAt: (messageId: string) => Promise<number | null>): Promise<ExpiryEntry[]>;
  listDue(nowMs: number, limit: number): Promise<ExpiryEntry[]>;
  nextExpiry(): Promise<number | null>;
  untrack(messageId: string): Promise<void>;
  addTombstones(keys: string[], untilMs: number): Promise<void>;
  hasTombstone(keys: string[], nowMs: number): Promise<boolean>;
  pruneTombstones(nowMs: number): Promise<number>;
}

type TimerRow = { ttl_sec: number; rev: number; rev_device: string; updated_at: number };
const MESSAGE_EXPIRY_COLUMNS =
  "message_id, conversation_id, is_group, direction, ttl_sec, expires_at_ms, displayed_at_ms";

type ExpiryRow = {
  message_id: string;
  conversation_id: string;
  is_group: number;
  direction: string;
  ttl_sec: number;
  expires_at_ms: number;
  displayed_at_ms: number | null;
};

function mapExpiry(r: ExpiryRow): ExpiryEntry {
  const e: ExpiryEntry = {
    messageId: r.message_id,
    conversationId: r.conversation_id,
    isGroup: r.is_group === 1,
    direction: r.direction === "outgoing" ? "outgoing" : "incoming",
    ttlSec: r.ttl_sec,
    expiresAtMs: r.expires_at_ms,
  };
  if (r.displayed_at_ms != null) e.displayedAtMs = r.displayed_at_ms;
  return e;
}

export class SqlDisappearingStore implements IDisappearingStore {
  constructor(private readonly db: IDatabase) {}

  async getTimer(conversationId: string): Promise<TimerState | null> {
    const r = await this.db.getFirst<TimerRow>(
      `SELECT ttl_sec, rev, rev_device, updated_at FROM disappearing_timers WHERE conversation_id = ?`,
      [conversationId],
    );
    return r ? { ttlSec: r.ttl_sec, rev: r.rev, dev: r.rev_device, updatedAt: r.updated_at } : null;
  }

  async setTimer(conversationId: string, s: TimerState): Promise<void> {
    await this.db.run(
      `INSERT INTO disappearing_timers (conversation_id, ttl_sec, rev, rev_device, updated_at) VALUES (?,?,?,?,?)
       ON CONFLICT(conversation_id) DO UPDATE SET ttl_sec = excluded.ttl_sec, rev = excluded.rev,
         rev_device = excluded.rev_device, updated_at = excluded.updated_at`,
      [conversationId, s.ttlSec, s.rev, s.dev, s.updatedAt],
    );
  }

  async track(e: ExpiryEntry): Promise<void> {
    await this.db.run(
      `INSERT OR REPLACE INTO message_expiry (message_id, conversation_id, is_group, direction, ttl_sec, expires_at_ms, displayed_at_ms)
       VALUES (?,?,?,?,?,?,?)`,
      [e.messageId, e.conversationId, e.isGroup ? 1 : 0, e.direction, e.ttlSec, e.expiresAtMs, e.displayedAtMs ?? null],
    );
  }

  async get(messageId: string): Promise<ExpiryEntry | null> {
    const r = await this.db.getFirst<ExpiryRow>(`SELECT ${MESSAGE_EXPIRY_COLUMNS} FROM message_expiry WHERE message_id = ?`, [messageId]);
    return r ? mapExpiry(r) : null;
  }

  async markDisplayed(ids: string[], atMs: number, receivedAt: (id: string) => Promise<number | null>): Promise<ExpiryEntry[]> {
    const changed: ExpiryEntry[] = [];
    for (const id of ids) {
      const cur = await this.get(id);
      if (!cur || cur.direction !== "incoming" || (cur.displayedAtMs != null && cur.displayedAtMs <= atMs)) continue;
      const received = (await receivedAt(id)) ?? atMs;
      const next: ExpiryEntry = { ...cur, displayedAtMs: atMs, expiresAtMs: incomingExpiresAt(received, cur.ttlSec, atMs) };
      await this.db.run(
        `UPDATE message_expiry SET displayed_at_ms = ?, expires_at_ms = ? WHERE message_id = ? AND (displayed_at_ms IS NULL OR displayed_at_ms > ?)`,
        [atMs, next.expiresAtMs, id, atMs],
      );
      changed.push(next);
    }
    return changed;
  }

  async listDue(nowMs: number, limit: number): Promise<ExpiryEntry[]> {
    const rows = await this.db.getAll<ExpiryRow>(
      `SELECT ${MESSAGE_EXPIRY_COLUMNS} FROM message_expiry WHERE expires_at_ms <= ? ORDER BY expires_at_ms ASC LIMIT ?`,
      [nowMs, limit],
    );
    return rows.map(mapExpiry);
  }

  async nextExpiry(): Promise<number | null> {
    const r = await this.db.getFirst<{ t: number | null }>(`SELECT MIN(expires_at_ms) AS t FROM message_expiry`);
    return r?.t ?? null;
  }

  async untrack(messageId: string): Promise<void> {
    await this.db.run(`DELETE FROM message_expiry WHERE message_id = ?`, [messageId]);
  }

  async addTombstones(keys: string[], untilMs: number): Promise<void> {
    for (const k of keys) {
      await this.db.run(
        `INSERT INTO disappeared_tombstones (tomb_key, expires_at) VALUES (?, ?)
         ON CONFLICT(tomb_key) DO UPDATE SET expires_at = MAX(expires_at, excluded.expires_at)`,
        [k, untilMs],
      );
    }
  }

  async hasTombstone(keys: string[], nowMs: number): Promise<boolean> {
    for (const k of keys) {
      const r = await this.db.getFirst<{ n: number }>(
        `SELECT 1 AS n FROM disappeared_tombstones WHERE tomb_key = ? AND expires_at > ?`,
        [k, nowMs],
      );
      if (r) return true;
    }
    return false;
  }

  async pruneTombstones(nowMs: number): Promise<number> {
    const r = await this.db.run(`DELETE FROM disappeared_tombstones WHERE expires_at <= ?`, [nowMs]);
    return r.changes;
  }
}

export class MemoryDisappearingStore implements IDisappearingStore {
  timers = new Map<string, TimerState>();
  expiry = new Map<string, ExpiryEntry>();
  tombstones = new Map<string, number>();

  async getTimer(id: string) {
    const t = this.timers.get(id);
    return t ? { ...t } : null;
  }
  async setTimer(id: string, s: TimerState) {
    this.timers.set(id, { ...s });
  }
  async track(e: ExpiryEntry) {
    this.expiry.set(e.messageId, { ...e });
  }
  async get(id: string) {
    const e = this.expiry.get(id);
    return e ? { ...e } : null;
  }
  async markDisplayed(ids: string[], atMs: number, receivedAt: (id: string) => Promise<number | null>) {
    const changed: ExpiryEntry[] = [];
    for (const id of ids) {
      const cur = this.expiry.get(id);
      if (!cur || cur.direction !== "incoming" || (cur.displayedAtMs != null && cur.displayedAtMs <= atMs)) continue;
      const received = (await receivedAt(id)) ?? atMs;
      const next = { ...cur, displayedAtMs: atMs, expiresAtMs: incomingExpiresAt(received, cur.ttlSec, atMs) };
      this.expiry.set(id, next);
      changed.push({ ...next });
    }
    return changed;
  }
  async listDue(nowMs: number, limit: number) {
    return [...this.expiry.values()]
      .filter((e) => e.expiresAtMs <= nowMs)
      .sort((a, b) => a.expiresAtMs - b.expiresAtMs)
      .slice(0, limit)
      .map((e) => ({ ...e }));
  }
  async nextExpiry() {
    let min: number | null = null;
    for (const e of this.expiry.values()) if (min == null || e.expiresAtMs < min) min = e.expiresAtMs;
    return min;
  }
  async untrack(id: string) {
    this.expiry.delete(id);
  }
  async addTombstones(keys: string[], untilMs: number) {
    for (const k of keys) this.tombstones.set(k, Math.max(untilMs, this.tombstones.get(k) ?? 0));
  }
  async hasTombstone(keys: string[], nowMs: number) {
    return keys.some((k) => (this.tombstones.get(k) ?? 0) > nowMs);
  }
  async pruneTombstones(nowMs: number) {
    let n = 0;
    for (const [k, t] of this.tombstones) if (t <= nowMs) {
      this.tombstones.delete(k);
      n++;
    }
    return n;
  }
}
