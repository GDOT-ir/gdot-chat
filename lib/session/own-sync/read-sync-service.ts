/**
 * Phase 3 round 1 — read notices to our own other devices (sync_read).
 *
 * When this device shows incoming messages, their read marks are queued in SQLCipher and sent to
 * every other ACTIVE own device as one end-to-end encrypted, padded sync_read message after a
 * random delay (up to READ_SYNC_MAX_DELAY_MS): batching + padding + jitter keep the server from
 * learning how many messages were read or exactly when the chat was opened. Each item carries the
 * real read time, so the other devices start disappearing timers from the right moment despite the
 * delay. Rows survive lock, restart and offline periods and are retried with backoff.
 */
import { randomUUID } from "@/lib/crypto/random-id";
import { isQuietDbCancel } from "@/lib/db/db-errors";
import type { IOwnSyncStore, ReadSyncOutboxRow } from "@/lib/db/own-sync-store";
import { MAX_READ_SYNC_ITEMS, serializeReadSync, type ReadSyncItem } from "@/lib/protocol/own-sync";

export const READ_SYNC_MAX_DELAY_MS = 30_000;
/** Give up on a queued notice after this long (the receivers' parked notices expire after 8 days too). */
export const READ_SYNC_MAX_AGE_MS = 8 * 24 * 3600 * 1000;
const RETRY_BASE_MS = 5_000;
const RETRY_MAX_MS = 10 * 60 * 1000;
const FLUSH_ROWS = 200;

/** Uniform random delay in [0, max) from the platform CSPRNG when available. */
export function randomReadSyncDelay(maxMs = READ_SYNC_MAX_DELAY_MS): number {
  const c = (globalThis as { crypto?: { getRandomValues?: (a: Uint32Array) => Uint32Array } }).crypto;
  if (c?.getRandomValues) {
    const a = new Uint32Array(1);
    c.getRandomValues(a);
    return Math.floor((a[0]! / 0x1_0000_0000) * maxMs);
  }
  return Math.floor(Math.random() * maxMs);
}

export type ReadSyncDeps = {
  store: IOwnSyncStore;
  /**
   * Encrypt + post one plaintext to every other active own device. Returns how many devices got it
   * (0 = this account has no other device: nothing to do). Throws on a failure worth retrying.
   */
  sendToOwnDevices: (plaintext: string) => Promise<number>;
  clock?: () => number;
  /** Delay before a flush after new reads (default: random up to 30 s). */
  delayMs?: () => number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
};

export class ReadSyncService {
  private readonly clock: () => number;
  private readonly delayMs: () => number;
  private readonly setTimer: (fn: () => void, ms: number) => unknown;
  private readonly clearTimer: (handle: unknown) => void;
  private timer: unknown = null;
  private flushing: Promise<number> | null = null;
  private stopped = false;

  constructor(private readonly d: ReadSyncDeps) {
    this.clock = d.clock ?? Date.now;
    this.delayMs = d.delayMs ?? (() => randomReadSyncDelay());
    this.setTimer = d.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
    this.clearTimer = d.clearTimer ?? ((h) => clearTimeout(h as ReturnType<typeof setTimeout>));
  }

  /** Queue read marks for our other devices; the send happens after the (random) delay. */
  async enqueue(items: ReadSyncItem[]): Promise<void> {
    if (items.length === 0) return;
    const now = this.clock();
    for (let i = 0; i < items.length; i += MAX_READ_SYNC_ITEMS) {
      const row: ReadSyncOutboxRow = {
        id: randomUUID(),
        items: items.slice(i, i + MAX_READ_SYNC_ITEMS),
        createdAt: now,
        nextAttemptAt: now,
        attempts: 0,
      };
      await this.d.store.enqueueReadSync(row);
    }
    this.schedule(this.delayMs());
  }

  /** After unlock / start: pick up anything left in the queue. */
  async start(): Promise<void> {
    this.stopped = false;
    try {
      const next = await this.d.store.nextReadSyncAttempt();
      if (next != null) this.schedule(Math.max(0, next - this.clock()) + this.delayMs());
    } catch (e) {
      if (!isQuietDbCancel(e)) throw e;
    }
  }

  stop(): void {
    this.stopped = true;
    if (this.timer != null) this.clearTimer(this.timer);
    this.timer = null;
  }

  private schedule(ms: number): void {
    if (this.stopped || this.timer != null) return;
    this.timer = this.setTimer(() => {
      this.timer = null;
      void this.flush().catch(() => undefined);
    }, Math.max(0, ms));
  }

  /** Send every due notice now (tests call this directly). Returns how many items were sent. */
  flush(): Promise<number> {
    if (this.flushing) return this.flushing;
    const run = this.flushInner().finally(() => {
      this.flushing = null;
    });
    this.flushing = run;
    return run;
  }

  private async flushInner(): Promise<number> {
    const now = this.clock();
    let rows: ReadSyncOutboxRow[];
    try {
      rows = await this.d.store.listReadSyncDue(now, FLUSH_ROWS);
    } catch (e) {
      if (isQuietDbCancel(e)) return 0;
      throw e;
    }
    const stale = rows.filter((r) => now - r.createdAt > READ_SYNC_MAX_AGE_MS || r.items.length === 0);
    if (stale.length) await this.d.store.deleteReadSync(stale.map((r) => r.id));
    const live = rows.filter((r) => !stale.includes(r));
    let sent = 0;
    // Merge rows into messages of at most MAX_READ_SYNC_ITEMS items.
    let batch: ReadSyncOutboxRow[] = [];
    let count = 0;
    const batches: ReadSyncOutboxRow[][] = [];
    for (const r of live) {
      if (count + r.items.length > MAX_READ_SYNC_ITEMS && batch.length) {
        batches.push(batch);
        batch = [];
        count = 0;
      }
      batch.push(r);
      count += r.items.length;
    }
    if (batch.length) batches.push(batch);

    for (const b of batches) {
      const items = b.flatMap((r) => r.items).slice(0, MAX_READ_SYNC_ITEMS);
      try {
        await this.d.sendToOwnDevices(serializeReadSync(items));
        await this.d.store.deleteReadSync(b.map((r) => r.id));
        sent += items.length;
      } catch (e) {
        if (isQuietDbCancel(e)) return sent;
        for (const r of b) {
          const attempts = r.attempts + 1;
          const wait = Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** Math.min(attempts, 10));
          await this.d.store.rescheduleReadSync(r.id, now + wait, attempts);
        }
        this.schedule(Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** Math.min(b[0]!.attempts + 1, 10)));
      }
    }
    if (rows.length === FLUSH_ROWS) this.schedule(0);
    return sent;
  }
}
