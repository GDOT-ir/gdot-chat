/**
 * Phase 3 round 1 — local state for own-device sync (SQLCipher tables of migration 019):
 * read marks (unread badge + idempotency), the read-notice outbox, and parked notices/receipts
 * that arrived before their message. The memory version is for tests and the default wiring.
 */
import type { IDatabase } from "./database-types";
import type { LocalMessage } from "./types";
import type { ReadSyncItem } from "@/lib/protocol/own-sync";

export type ReadMark = { messageId: string; conversationId: string; readAtMs: number };
export type ReadSyncOutboxRow = { id: string; items: ReadSyncItem[]; createdAt: number; nextAttemptAt: number; attempts: number };
export type ParkedKind = "read" | "receipt";
export type ParkedRow = { key: string; kind: ParkedKind; data: Record<string, unknown>; expiresAt: number };

export interface IOwnSyncStore {
  /** True when countUnread is exact (SQL, or memory with a message source). */
  readonly exactUnread: boolean;
  /** Records read marks; returns the message ids that were NOT read before (idempotent). */
  markRead(marks: ReadMark[]): Promise<string[]>;
  isRead(messageId: string): Promise<boolean>;
  /** Incoming, non-system messages of a chat without a read mark. */
  countUnread(conversationId: string): Promise<number>;
  enqueueReadSync(row: ReadSyncOutboxRow): Promise<void>;
  listReadSyncDue(nowMs: number, limit: number): Promise<ReadSyncOutboxRow[]>;
  /** The earliest next attempt of any queued row (null when the queue is empty). */
  nextReadSyncAttempt(): Promise<number | null>;
  deleteReadSync(ids: string[]): Promise<void>;
  rescheduleReadSync(id: string, nextAttemptAt: number, attempts: number): Promise<void>;
  park(row: ParkedRow): Promise<void>;
  /** Returns and removes the parked rows for these keys that have not expired. */
  takeParked(keys: string[], nowMs: number): Promise<ParkedRow[]>;
  prune(nowMs: number): Promise<void>;
}

type ReadRow = { message_id: string };
const READ_SYNC_OUTBOX_COLUMNS =
  "id, items_json, created_at, next_attempt_at, attempts";
const OWN_SYNC_PARKED_COLUMNS = "park_key, kind, data_json, expires_at";

type OutboxRow = { id: string; items_json: string; created_at: number; next_attempt_at: number; attempts: number };
type ParkRow = { park_key: string; kind: string; data_json: string; expires_at: number };

function parseItems(json: string): ReadSyncItem[] {
  try {
    const v = JSON.parse(json) as unknown;
    return Array.isArray(v) ? (v as ReadSyncItem[]) : [];
  } catch {
    return [];
  }
}

function parseData(json: string): Record<string, unknown> {
  try {
    const v = JSON.parse(json) as unknown;
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

export class SqlOwnSyncStore implements IOwnSyncStore {
  readonly exactUnread = true;
  constructor(private readonly db: IDatabase) {}

  async markRead(marks: ReadMark[]): Promise<string[]> {
    const fresh: string[] = [];
    for (const m of marks) {
      const had = await this.db.getFirst<ReadRow>("SELECT message_id FROM message_reads WHERE message_id = ?", [m.messageId]);
      if (had) continue;
      await this.db.run(
        "INSERT OR IGNORE INTO message_reads (message_id, conversation_id, read_at_ms) VALUES (?,?,?)",
        [m.messageId, m.conversationId, m.readAtMs],
      );
      fresh.push(m.messageId);
    }
    return fresh;
  }

  async isRead(messageId: string): Promise<boolean> {
    return !!(await this.db.getFirst<ReadRow>("SELECT message_id FROM message_reads WHERE message_id = ?", [messageId]));
  }

  async countUnread(conversationId: string): Promise<number> {
    const row = await this.db.getFirst<{ n: number }>(
      "SELECT COUNT(*) AS n FROM messages m LEFT JOIN message_reads r ON r.message_id = m.id " +
        "WHERE m.conversation_id = ? AND m.direction = 'incoming' AND COALESCE(m.kind, 'text') != 'system' AND r.message_id IS NULL",
      [conversationId],
    );
    return row?.n ?? 0;
  }

  async enqueueReadSync(row: ReadSyncOutboxRow): Promise<void> {
    await this.db.run(
      "INSERT OR REPLACE INTO read_sync_outbox (id, items_json, created_at, next_attempt_at, attempts) VALUES (?,?,?,?,?)",
      [row.id, JSON.stringify(row.items), row.createdAt, row.nextAttemptAt, row.attempts],
    );
  }

  async listReadSyncDue(nowMs: number, limit: number): Promise<ReadSyncOutboxRow[]> {
    const rows = await this.db.getAll<OutboxRow>(
      `SELECT ${READ_SYNC_OUTBOX_COLUMNS} FROM read_sync_outbox WHERE next_attempt_at <= ? ORDER BY created_at ASC LIMIT ?`,
      [nowMs, limit],
    );
    return rows.map((r) => ({
      id: r.id,
      items: parseItems(r.items_json),
      createdAt: r.created_at,
      nextAttemptAt: r.next_attempt_at,
      attempts: r.attempts,
    }));
  }

  async nextReadSyncAttempt(): Promise<number | null> {
    const row = await this.db.getFirst<{ t: number | null }>("SELECT MIN(next_attempt_at) AS t FROM read_sync_outbox");
    return row?.t ?? null;
  }

  async deleteReadSync(ids: string[]): Promise<void> {
    for (const id of ids) await this.db.run("DELETE FROM read_sync_outbox WHERE id = ?", [id]);
  }

  async rescheduleReadSync(id: string, nextAttemptAt: number, attempts: number): Promise<void> {
    await this.db.run("UPDATE read_sync_outbox SET next_attempt_at = ?, attempts = ? WHERE id = ?", [nextAttemptAt, attempts, id]);
  }

  async park(row: ParkedRow): Promise<void> {
    await this.db.run(
      "INSERT OR REPLACE INTO own_sync_parked (park_key, kind, data_json, expires_at) VALUES (?,?,?,?)",
      [row.key, row.kind, JSON.stringify(row.data), row.expiresAt],
    );
  }

  async takeParked(keys: string[], nowMs: number): Promise<ParkedRow[]> {
    if (keys.length === 0) return [];
    const unique = [...new Set(keys)];
    const CHUNK_SIZE = 500;
    return this.db.withTransaction(async () => {
      const out: ParkedRow[] = [];
      for (let i = 0; i < unique.length; i += CHUNK_SIZE) {
        const chunk = unique.slice(i, i + CHUNK_SIZE);
        const placeholders = chunk.map(() => "?").join(",");
        const rows = await this.db.getAll<ParkRow>(
          `SELECT ${OWN_SYNC_PARKED_COLUMNS} FROM own_sync_parked WHERE park_key IN (${placeholders})`,
          chunk,
        );
        if (rows.length > 0) {
          const foundKeys = rows.map((r) => r.park_key);
          const delPlaceholders = foundKeys.map(() => "?").join(",");
          await this.db.run(
            `DELETE FROM own_sync_parked WHERE park_key IN (${delPlaceholders})`,
            foundKeys,
          );
          for (const r of rows) {
            if (r.expires_at <= nowMs) continue;
            out.push({
              key: r.park_key,
              kind: r.kind === "receipt" ? "receipt" : "read",
              data: parseData(r.data_json),
              expiresAt: r.expires_at,
            });
          }
        }
      }
      return out;
    });
  }

  async prune(nowMs: number): Promise<void> {
    await this.db.run("DELETE FROM own_sync_parked WHERE expires_at <= ?", [nowMs]);
    await this.db.run(
      "DELETE FROM message_reads WHERE NOT EXISTS (SELECT 1 FROM messages m WHERE m.id = message_reads.message_id)",
    );
  }
}

/** In-memory store. Pass the message source to get exact unread counts (tests / default wiring). */
export class MemoryOwnSyncStore implements IOwnSyncStore {
  readonly reads = new Map<string, ReadMark>();
  readonly outbox = new Map<string, ReadSyncOutboxRow>();
  readonly parked = new Map<string, ParkedRow>();

  readonly exactUnread: boolean;

  constructor(private readonly messages?: () => Iterable<LocalMessage> | Promise<Iterable<LocalMessage>>) {
    this.exactUnread = !!messages;
  }

  async markRead(marks: ReadMark[]): Promise<string[]> {
    const fresh: string[] = [];
    for (const m of marks) {
      if (this.reads.has(m.messageId)) continue;
      this.reads.set(m.messageId, { ...m });
      fresh.push(m.messageId);
    }
    return fresh;
  }

  async isRead(messageId: string): Promise<boolean> {
    return this.reads.has(messageId);
  }

  async countUnread(conversationId: string): Promise<number> {
    if (!this.messages) return 0;
    let n = 0;
    for (const m of await this.messages()) {
      if (m.conversationId === conversationId && m.direction === "incoming" && m.kind !== "system" && !this.reads.has(m.id)) n++;
    }
    return n;
  }

  async enqueueReadSync(row: ReadSyncOutboxRow): Promise<void> {
    this.outbox.set(row.id, { ...row, items: [...row.items] });
  }

  async listReadSyncDue(nowMs: number, limit: number): Promise<ReadSyncOutboxRow[]> {
    return [...this.outbox.values()]
      .filter((r) => r.nextAttemptAt <= nowMs)
      .sort((a, b) => a.createdAt - b.createdAt)
      .slice(0, limit)
      .map((r) => ({ ...r, items: [...r.items] }));
  }

  async nextReadSyncAttempt(): Promise<number | null> {
    let min: number | null = null;
    for (const r of this.outbox.values()) if (min == null || r.nextAttemptAt < min) min = r.nextAttemptAt;
    return min;
  }

  async deleteReadSync(ids: string[]): Promise<void> {
    for (const id of ids) this.outbox.delete(id);
  }

  async rescheduleReadSync(id: string, nextAttemptAt: number, attempts: number): Promise<void> {
    const r = this.outbox.get(id);
    if (r) this.outbox.set(id, { ...r, nextAttemptAt, attempts });
  }

  async park(row: ParkedRow): Promise<void> {
    this.parked.set(row.key, { ...row, data: { ...row.data } });
  }

  async takeParked(keys: string[], nowMs: number): Promise<ParkedRow[]> {
    const out: ParkedRow[] = [];
    for (const k of keys) {
      const r = this.parked.get(k);
      if (!r) continue;
      this.parked.delete(k);
      if (r.expiresAt > nowMs) out.push(r);
    }
    return out;
  }

  async prune(nowMs: number): Promise<void> {
    for (const [k, r] of this.parked) if (r.expiresAt <= nowMs) this.parked.delete(k);
    if (this.messages) {
      const alive = new Set<string>();
      for (const m of await this.messages()) alive.add(m.id);
      for (const id of [...this.reads.keys()]) if (!alive.has(id)) this.reads.delete(id);
    }
  }
}
