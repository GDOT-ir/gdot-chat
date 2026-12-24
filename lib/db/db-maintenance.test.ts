/**
 * PERF-16: unit tests for throttled idle/background DB maintenance (lib/db/db-maintenance.ts)
 * with a fake clock and a fake in-memory IDatabase. Every test builds its own scheduler and db.
 */
import { describe, expect, it, vi } from "vitest";

import {
  DB_MAINTENANCE_FTS_INTERVAL_MS,
  DB_MAINTENANCE_WAL_INTERVAL_MS,
  DbMaintenanceScheduler,
  FTS_OPTIMIZE_SQL,
  PRAGMA_OPTIMIZE_SQL,
  runDbMaintenance,
  WAL_CHECKPOINT_TRUNCATE_SQL,
  dbMaintenanceScheduler,
  type DbMaintenanceTarget,
} from "@/lib/db/db-maintenance";
import { DbLockedError } from "@/lib/db/db-errors";

const MIN = 60 * 1000;
const HOUR = 60 * MIN;

function fakeDb(opts: { open?: boolean; fts?: boolean; failOn?: (sql: string) => unknown; gate?: Promise<void> } = {}) {
  const log: string[] = [];
  const state = { open: opts.open ?? true, fts: opts.fts ?? true };
  const db: DbMaintenanceTarget = {
    isOpen: () => state.open,
    async getFirst<T>(sql: string): Promise<T | null> {
      log.push(sql);
      if (opts.gate) await opts.gate;
      const err = opts.failOn?.(sql);
      if (err) throw err;
      return (state.fts ? { name: "messages_fts" } : null) as T | null;
    },
    async run(sql: string) {
      log.push(sql);
      if (opts.gate) await opts.gate;
      const err = opts.failOn?.(sql);
      if (err) throw err;
      if (!state.open) throw new DbLockedError();
      return { changes: 0, lastInsertRowId: 0 };
    },
  };
  return { db, log, state };
}

function clock(start = 1_000_000) {
  let t = start;
  return { now: () => t, advance: (ms: number) => void (t += ms) };
}

const maintenanceSql = (log: string[]) =>
  log.filter((s) => [FTS_OPTIMIZE_SQL, PRAGMA_OPTIMIZE_SQL, WAL_CHECKPOINT_TRUNCATE_SQL].includes(s));

describe("DbMaintenanceScheduler throttling", () => {
  it("defaults are 15 minutes (WAL truncate) and 24 hours (FTS optimize)", () => {
    expect(DB_MAINTENANCE_WAL_INTERVAL_MS).toBe(15 * MIN);
    expect(DB_MAINTENANCE_FTS_INTERVAL_MS).toBe(24 * HOUR);
  });

  it("first run does both, then WAL waits 15 min and FTS waits 24 h", async () => {
    const c = clock();
    const s = new DbMaintenanceScheduler({ now: c.now });
    const { db, log } = fakeDb();

    expect(await s.run(db)).toEqual({ ranWalCheckpoint: true, ranFtsOptimize: true });
    expect(s.getLastRun()).toEqual({ lastWalCheckpointAt: c.now(), lastFtsOptimizeAt: c.now() });

    log.length = 0;
    c.advance(5 * MIN);
    expect(await s.run(db)).toEqual({ ranWalCheckpoint: false, ranFtsOptimize: false, skippedReason: "not-due" });
    expect(maintenanceSql(log)).toEqual([]);

    c.advance(10 * MIN); // 15 min since last
    expect(await s.run(db)).toEqual({ ranWalCheckpoint: true, ranFtsOptimize: false });
    expect(maintenanceSql(log)).toEqual([WAL_CHECKPOINT_TRUNCATE_SQL]);

    log.length = 0;
    c.advance(14 * MIN);
    expect((await s.run(db)).skippedReason).toBe("not-due");

    c.advance(24 * HOUR); // FTS due as well
    expect(await s.run(db)).toEqual({ ranWalCheckpoint: true, ranFtsOptimize: true });
    expect(maintenanceSql(log)).toEqual([FTS_OPTIMIZE_SQL, PRAGMA_OPTIMIZE_SQL, WAL_CHECKPOINT_TRUNCATE_SQL]);
  });

  it("FTS optimize not due before 24 h even when WAL is due repeatedly", async () => {
    const c = clock();
    const s = new DbMaintenanceScheduler({ now: c.now });
    const { db } = fakeDb();
    await s.run(db);
    for (let i = 0; i < 10; i++) {
      c.advance(HOUR);
      const r = await s.run(db);
      expect(r.ranFtsOptimize).toBe(false);
      expect(r.ranWalCheckpoint).toBe(true);
    }
    c.advance(14 * HOUR);
    expect((await s.run(db)).ranFtsOptimize).toBe(true);
  });

  it("intervals are configurable per scheduler and per call; force ignores throttles", async () => {
    const c = clock();
    const s = new DbMaintenanceScheduler({ now: c.now, walIntervalMs: 1000, ftsIntervalMs: 2000 });
    const { db } = fakeDb();
    await s.run(db);
    c.advance(1000);
    expect(await s.run(db)).toEqual({ ranWalCheckpoint: true, ranFtsOptimize: false });
    c.advance(1000);
    expect(await s.run(db)).toEqual({ ranWalCheckpoint: true, ranFtsOptimize: true });
    expect(await s.run(db, { walIntervalMs: 10 * HOUR, ftsIntervalMs: 10 * HOUR })).toMatchObject({ skippedReason: "not-due" });
    expect(await s.run(db, { force: true })).toEqual({ ranWalCheckpoint: true, ranFtsOptimize: true });
  });

  it("a clock that jumped backwards does not block maintenance forever", async () => {
    const c = clock();
    const s = new DbMaintenanceScheduler({ now: c.now });
    const { db } = fakeDb();
    await s.run(db);
    c.advance(-5 * HOUR);
    expect(await s.run(db)).toEqual({ ranWalCheckpoint: true, ranFtsOptimize: true });
  });

  it("reset forgets throttle history", async () => {
    const c = clock();
    const s = new DbMaintenanceScheduler({ now: c.now });
    const { db } = fakeDb();
    await s.run(db);
    expect((await s.run(db)).skippedReason).toBe("not-due");
    s.reset();
    expect(s.getLastRun()).toEqual({ lastWalCheckpointAt: null, lastFtsOptimizeAt: null });
    expect(await s.run(db)).toEqual({ ranWalCheckpoint: true, ranFtsOptimize: true });
  });
});

describe("DbMaintenanceScheduler ordering and safety", () => {
  it("runs FTS optimize + PRAGMA optimize before the WAL TRUNCATE checkpoint", async () => {
    const s = new DbMaintenanceScheduler({ now: () => 1 });
    const { db, log } = fakeDb();
    await s.run(db);
    expect(maintenanceSql(log)).toEqual([FTS_OPTIMIZE_SQL, PRAGMA_OPTIMIZE_SQL, WAL_CHECKPOINT_TRUNCATE_SQL]);
  });

  it("dedups concurrent overlapping runs", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const s = new DbMaintenanceScheduler({ now: () => 1 });
    const { db, log } = fakeDb({ gate });
    const first = s.run(db);
    await Promise.resolve();
    const second = await s.run(db);
    expect(second).toEqual({ ranWalCheckpoint: false, ranFtsOptimize: false, skippedReason: "in-flight" });
    release();
    expect(await first).toEqual({ ranWalCheckpoint: true, ranFtsOptimize: true });
    expect(maintenanceSql(log)).toEqual([FTS_OPTIMIZE_SQL, PRAGMA_OPTIMIZE_SQL, WAL_CHECKPOINT_TRUNCATE_SQL]);
    // Guard released: later calls work again (throttled).
    expect((await s.run(db)).skippedReason).toBe("not-due");
  });

  it("closed / missing DB is a no-op that never touches the database", async () => {
    const s = new DbMaintenanceScheduler({ now: () => 1 });
    const { db, log } = fakeDb({ open: false });
    expect(await s.run(db)).toEqual({ ranWalCheckpoint: false, ranFtsOptimize: false, skippedReason: "closed" });
    expect(await s.run(null)).toMatchObject({ skippedReason: "closed" });
    expect(await s.run(undefined)).toMatchObject({ skippedReason: "closed" });
    expect(log).toEqual([]);
    expect(s.getLastRun()).toEqual({ lastWalCheckpointAt: null, lastFtsOptimizeAt: null });
  });

  it("isOpen throwing is treated as closed", async () => {
    const s = new DbMaintenanceScheduler({ now: () => 1 });
    const db = { isOpen: () => { throw new Error("boom"); }, run: vi.fn(), getFirst: vi.fn() } as unknown as DbMaintenanceTarget;
    expect(await s.run(db)).toMatchObject({ skippedReason: "closed" });
    expect(db.run).not.toHaveBeenCalled();
  });

  it("DB locked while closing mid-run (DbLockedError): resolves without throwing and retries next time", async () => {
    const c = clock();
    const s = new DbMaintenanceScheduler({ now: c.now });
    let locked = true;
    const { db } = fakeDb({ failOn: () => (locked ? new DbLockedError() : undefined) });
    await expect(s.run(db)).resolves.toEqual({ ranWalCheckpoint: false, ranFtsOptimize: false, skippedReason: "error" });
    expect(s.getLastRun()).toEqual({ lastWalCheckpointAt: null, lastFtsOptimizeAt: null });
    locked = false;
    expect(await s.run(db)).toEqual({ ranWalCheckpoint: true, ranFtsOptimize: true });
  });

  it("DB closed between steps: WAL checkpoint is skipped, result reports closed", async () => {
    const s = new DbMaintenanceScheduler({ now: () => 1 });
    const f = fakeDb();
    const orig = f.db.run.bind(f.db);
    f.db.run = async (sql: string) => {
      const r = await orig(sql);
      if (sql === PRAGMA_OPTIMIZE_SQL) f.state.open = false;
      return r;
    };
    expect(await s.run(f.db)).toEqual({ ranWalCheckpoint: false, ranFtsOptimize: true, skippedReason: undefined });
    expect(f.log).not.toContain(WAL_CHECKPOINT_TRUNCATE_SQL);
  });

  it("transient SQLITE_BUSY on the WAL checkpoint is swallowed; FTS result kept", async () => {
    const s = new DbMaintenanceScheduler({ now: () => 1 });
    const { db } = fakeDb({ failOn: (sql) => (sql === WAL_CHECKPOINT_TRUNCATE_SQL ? new Error("database is locked") : undefined) });
    await expect(s.run(db)).resolves.toEqual({ ranWalCheckpoint: false, ranFtsOptimize: true });
  });

  it("pre-migration DB without messages_fts: skips FTS optimize, still runs PRAGMA optimize and WAL truncate", async () => {
    const s = new DbMaintenanceScheduler({ now: () => 1 });
    const { db, log } = fakeDb({ fts: false });
    expect(await s.run(db)).toEqual({ ranWalCheckpoint: true, ranFtsOptimize: true });
    expect(maintenanceSql(log)).toEqual([PRAGMA_OPTIMIZE_SQL, WAL_CHECKPOINT_TRUNCATE_SQL]);
  });

  it("FTS optimize failing does not prevent the WAL truncate", async () => {
    const s = new DbMaintenanceScheduler({ now: () => 1 });
    const { db, log } = fakeDb({ failOn: (sql) => (sql === FTS_OPTIMIZE_SQL ? new Error("fts boom") : undefined) });
    expect(await s.run(db)).toEqual({ ranWalCheckpoint: true, ranFtsOptimize: false });
    expect(log).toContain(WAL_CHECKPOINT_TRUNCATE_SQL);
    expect(s.getLastRun().lastFtsOptimizeAt).toBeNull();
  });

  it("never logs in non-__DEV__ builds and never rejects via runDbMaintenance", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    dbMaintenanceScheduler.reset();
    const { db } = fakeDb({ failOn: () => new Error("secret plaintext?") });
    await expect(runDbMaintenance(db)).resolves.toMatchObject({ skippedReason: "error" });
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
    dbMaintenanceScheduler.reset();
  });
});
