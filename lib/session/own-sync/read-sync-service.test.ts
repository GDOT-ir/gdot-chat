/**
 * Phase 3 round 1 — read notices to our other devices: queued durably, sent after a delay,
 * merged into batches of at most 64, padded, retried with backoff, dropped when stale.
 * Memory store + injected clock / timers; random ids per test.
 */
import { randomUUID } from "node:crypto";

import { describe, expect, it } from "vitest";

import { MemoryOwnSyncStore } from "@/lib/db/own-sync-store";
import { MAX_READ_SYNC_ITEMS, READ_SYNC_PAD_BUCKETS, parseOwnSync, type ReadSyncItem } from "@/lib/protocol/own-sync";
import {
  READ_SYNC_MAX_AGE_MS,
  READ_SYNC_MAX_DELAY_MS,
  ReadSyncService,
  randomReadSyncDelay,
} from "@/lib/session/own-sync/read-sync-service";

function harness(opts?: { fail?: () => boolean; delay?: number }) {
  let now = 5_000_000;
  const timers: { fn: () => void; ms: number }[] = [];
  const sent: string[] = [];
  const store = new MemoryOwnSyncStore();
  const svc = new ReadSyncService({
    store,
    clock: () => now,
    delayMs: () => opts?.delay ?? 7_000,
    setTimer: (fn, ms) => {
      const t = { fn, ms };
      timers.push(t);
      return t;
    },
    clearTimer: (h) => {
      const i = timers.indexOf(h as never);
      if (i >= 0) timers.splice(i, 1);
    },
    sendToOwnDevices: async (p) => {
      if (opts?.fail?.()) throw new Error("offline");
      sent.push(p);
      return 1;
    },
  });
  return {
    svc,
    store,
    sent,
    timers,
    advance: (ms: number) => {
      now += ms;
    },
    async fireAll() {
      const due = timers.splice(0);
      for (const t of due) t.fn();
      await new Promise((r) => setTimeout(r, 0));
      await svc.flush();
    },
  };
}

const item = (): ReadSyncItem => ({ c: randomUUID(), m: randomUUID(), a: Date.now(), s: randomUUID() });

describe("ReadSyncService", () => {
  it("waits for the delay, then sends one padded batch with the real read times", async () => {
    const h = harness();
    const items = [item(), item(), item()];
    await h.svc.enqueue(items);
    expect(h.sent).toHaveLength(0);
    expect(h.timers.map((t) => t.ms)).toEqual([7_000]);
    await h.fireAll();
    expect(h.sent).toHaveLength(1);
    expect(READ_SYNC_PAD_BUCKETS).toContain(h.sent[0]!.length as never);
    const p = parseOwnSync(h.sent[0]!);
    expect(p?.kind === "read" && p.payload.items.map((i) => i.m)).toEqual(items.map((i) => i.m));
    expect(p?.kind === "read" && p.payload.items.map((i) => i.a)).toEqual(items.map((i) => i.a));
    expect(await h.store.nextReadSyncAttempt()).toBeNull();
  });

  it("merges many reads into batches of at most 64", async () => {
    const h = harness();
    const items = Array.from({ length: 150 }, item);
    await h.svc.enqueue(items.slice(0, 10));
    await h.svc.enqueue(items.slice(10));
    await h.fireAll();
    const batches = h.sent.map((s) => parseOwnSync(s)).map((p) => (p?.kind === "read" ? p.payload.items : []));
    expect(batches.every((b) => b.length <= MAX_READ_SYNC_ITEMS)).toBe(true);
    expect(new Set(batches.flat().map((i) => i.m))).toEqual(new Set(items.map((i) => i.m)));
  });

  it("keeps notices when sending fails and retries later with backoff", async () => {
    let failing = true;
    const h = harness({ fail: () => failing });
    await h.svc.enqueue([item()]);
    await h.fireAll();
    expect(h.sent).toHaveLength(0);
    expect(await h.store.nextReadSyncAttempt()).not.toBeNull();
    expect(await h.svc.flush()).toBe(0); // not due yet
    failing = false;
    h.advance(60 * 60 * 1000);
    expect(await h.svc.flush()).toBe(1);
    expect(h.sent).toHaveLength(1);
  });

  it("drops notices older than the max age instead of sending them", async () => {
    const h = harness();
    await h.svc.enqueue([item()]);
    h.advance(READ_SYNC_MAX_AGE_MS + 1);
    expect(await h.svc.flush()).toBe(0);
    expect(h.sent).toHaveLength(0);
    expect(await h.store.nextReadSyncAttempt()).toBeNull();
  });

  it("start() picks up a queue left from before; stop() cancels the timer", async () => {
    const h = harness();
    await h.store.enqueueReadSync({ id: randomUUID(), items: [item()], createdAt: 5_000_000, nextAttemptAt: 5_000_000, attempts: 0 });
    await h.svc.start();
    expect(h.timers).toHaveLength(1);
    h.svc.stop();
    expect(h.timers).toHaveLength(0);
    await h.svc.start();
    await h.fireAll();
    expect(h.sent).toHaveLength(1);
  });

  it("random delay stays within 0..30 s", () => {
    for (let i = 0; i < 200; i++) {
      const d = randomReadSyncDelay();
      expect(d).toBeGreaterThanOrEqual(0);
      expect(d).toBeLessThan(READ_SYNC_MAX_DELAY_MS);
    }
  });
});
