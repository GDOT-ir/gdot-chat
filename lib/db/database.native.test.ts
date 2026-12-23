/**
 * GC-16: SqlCipherDatabase over a fake expo-sqlite. One open at a time (single-flight), a failed
 * open retries cleanly, close never orphans a handle that is still opening, and a dead native
 * handle (NPE from NativeDatabase.*) becomes a quiet DbLockedError + one onDeadHandle report.
 * Every test builds its own database instance and its own fake native layer.
 */
import * as SQLite from "expo-sqlite";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { SqlCipherDatabase } from "./database.native";
import { DB_HANDLE_DEAD, DbLockedError, isQuietDbCancel } from "./db-errors";

type Deferred = { promise: Promise<void>; resolve: () => void; reject: (e: unknown) => void };
function deferred(): Deferred {
  let resolve!: () => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

type FakeHandle = {
  id: number;
  closed: boolean;
  execAsync: ReturnType<typeof vi.fn>;
  getFirstAsync: ReturnType<typeof vi.fn>;
  getAllAsync: ReturnType<typeof vi.fn>;
  runAsync: ReturnType<typeof vi.fn>;
  closeAsync: ReturnType<typeof vi.fn>;
};

const native = vi.hoisted(() => ({
  handles: [] as unknown[],
  /** Optional gate each openDatabaseAsync waits for. */
  openGate: null as Promise<void> | null,
  /** Next openDatabaseAsync rejects with this. */
  openError: null as unknown,
  /** Next PRAGMA key exec rejects with this. */
  keyError: null as unknown,
  closeGate: null as Promise<void> | null,
  deleteDatabaseAsync: null as unknown as ReturnType<typeof import("vitest").vi.fn>,
}));

vi.mock("expo-sqlite", async () => {
  const { vi: v } = await import("vitest");
  native.deleteDatabaseAsync = v.fn(async () => undefined);
  return {
    openDatabaseAsync: v.fn(async () => {
      if (native.openGate) await native.openGate;
      if (native.openError) {
        const e = native.openError;
        native.openError = null;
        throw e;
      }
      const h = {
        id: native.handles.length + 1,
        closed: false,
        execAsync: v.fn(async (sql: string) => {
          if (/^PRAGMA key/.test(sql) && native.keyError) {
            const e = native.keyError;
            native.keyError = null;
            throw e;
          }
        }),
        getFirstAsync: v.fn(async (sql: string) => (sql === "PRAGMA secure_delete" ? { secure_delete: 1 } : { c: 1 })),
        getAllAsync: v.fn(async () => [{ x: 1 }]),
        runAsync: v.fn(async () => ({ changes: 1, lastInsertRowId: 1 })),
        closeAsync: v.fn(async () => {
          if (native.closeGate) await native.closeGate;
          h.closed = true;
        }),
      };
      native.handles.push(h);
      return h;
    }),
    deleteDatabaseAsync: (...a: unknown[]) => (native.deleteDatabaseAsync as (...args: unknown[]) => unknown)(...a),
  };
});
vi.mock("./migration-runner", () => ({
  MigrationRunner: class {
    async runMigrations() {}
  },
}));


const handles = () => native.handles as FakeHandle[];
const openCalls = () => vi.mocked(SQLite.openDatabaseAsync).mock.calls.length;
const liveHandles = () => handles().filter((h) => !h.closed);
const npe = () =>
  new Error(
    "Call to function 'NativeDatabase.prepareAsync' has been rejected.\n→ Caused by: java.lang.NullPointerException",
  );
const pass = () => `pass-${crypto.randomUUID()}`;

beforeEach(() => {
  native.handles.length = 0;
  native.openGate = null;
  native.openError = null;
  native.keyError = null;
  native.closeGate = null;
  vi.mocked(SQLite.openDatabaseAsync).mockClear();
});

describe("SqlCipherDatabase.open is single-flight (GC-16)", () => {
  it.each([2, 5, 12])("%i concurrent opens share one openDatabaseAsync and one wrapper", async (n) => {
    const db = new SqlCipherDatabase();
    const gate = deferred();
    native.openGate = gate.promise;
    const opens = Array.from({ length: n }, () => db.open(pass()));
    gate.resolve();
    await Promise.all(opens);
    expect(openCalls()).toBe(1);
    expect(handles()).toHaveLength(1);
    expect(db.isOpen()).toBe(true);
    // Keyed exactly once.
    expect(handles()[0]!.execAsync.mock.calls.filter(([s]) => /^PRAGMA key/.test(String(s)))).toHaveLength(1);
  });

  it("open on an open DB is a no-op", async () => {
    const db = new SqlCipherDatabase();
    await db.open(pass());
    await db.open(pass());
    expect(openCalls()).toBe(1);
  });

  it("a failed open (native open throws) clears the in-flight open; the retry opens", async () => {
    const db = new SqlCipherDatabase();
    native.openError = new Error("disk I/O");
    await expect(db.open(pass())).rejects.toThrow("disk I/O");
    expect(db.isOpen()).toBe(false);
    await db.open(pass());
    expect(db.isOpen()).toBe(true);
    expect(openCalls()).toBe(2);
  });

  it("a failed open after the handle exists (wrong key) closes that handle; the retry opens a new one", async () => {
    const db = new SqlCipherDatabase();
    native.keyError = new Error("file is not a database");
    const [a, b] = await Promise.allSettled([db.open(pass()), db.open(pass())]);
    expect(a.status).toBe("rejected");
    expect(b.status).toBe("rejected");
    expect(db.isOpen()).toBe(false);
    expect(handles()[0]!.closed).toBe(true);
    await db.open(pass());
    expect(db.isOpen()).toBe(true);
    expect(liveHandles()).toHaveLength(1);
    expect(openCalls()).toBe(2);
  });

  it("open → close → open works and never leaves two live handles", async () => {
    const db = new SqlCipherDatabase();
    await db.open(pass());
    await db.close();
    expect(db.isOpen()).toBe(false);
    expect(liveHandles()).toHaveLength(0);
    await db.open(pass());
    expect(db.isOpen()).toBe(true);
    expect(liveHandles()).toHaveLength(1);
    expect(await db.getFirst("SELECT 1")).toEqual({ c: 1 });
  });

  it("close during an open waits for it and closes its handle (no orphan)", async () => {
    const db = new SqlCipherDatabase();
    const gate = deferred();
    native.openGate = gate.promise;
    const opening = db.open(pass());
    const closing = db.close();
    gate.resolve();
    await opening;
    await closing;
    expect(db.isOpen()).toBe(false);
    expect(handles()).toHaveLength(1);
    expect(liveHandles()).toHaveLength(0);
  });

  it("open during a close waits for the close, then opens a fresh handle", async () => {
    const db = new SqlCipherDatabase();
    await db.open(pass());
    const gate = deferred();
    native.closeGate = gate.promise;
    const closing = db.close();
    const opening = db.open(pass());
    await Promise.resolve();
    expect(openCalls()).toBe(1);
    gate.resolve();
    await closing;
    await opening;
    expect(db.isOpen()).toBe(true);
    expect(openCalls()).toBe(2);
    expect(liveHandles()).toHaveLength(1);
  });

  it("deleteDatabase during an open closes that handle first", async () => {
    const db = new SqlCipherDatabase();
    const gate = deferred();
    native.openGate = gate.promise;
    const opening = db.open(pass());
    const deleting = db.deleteDatabase();
    gate.resolve();
    await opening;
    await deleting;
    expect(liveHandles()).toHaveLength(0);
    expect(native.deleteDatabaseAsync).toHaveBeenCalled();
  });
});

describe("dead native handle → DbLockedError (GC-16)", () => {
  const ops: [string, (db: SqlCipherDatabase) => Promise<unknown>, keyof FakeHandle][] = [
    ["run", (db) => db.run("INSERT INTO t VALUES (1)"), "runAsync"],
    ["getFirst", (db) => db.getFirst("SELECT 1"), "getFirstAsync"],
    ["getAll", (db) => db.getAll("SELECT 1"), "getAllAsync"],
    ["withTransaction", (db) => db.withTransaction(async () => db.run("UPDATE t SET x = 1")), "runAsync"],
  ];

  it.each(ops)("%s: the NPE maps to DbLockedError, isOpen() turns false, the listener hears it once", async (_n, op, method) => {
    const db = new SqlCipherDatabase();
    await db.open(pass());
    const onDead = vi.fn();
    db.onDeadHandle(onDead);
    const h = handles()[0]!;
    (h[method] as ReturnType<typeof vi.fn>).mockRejectedValue(npe());

    const err = await op(db).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(DbLockedError);
    expect((err as Error).message).toBe(DB_HANDLE_DEAD);
    expect(isQuietDbCancel(err)).toBe(true);
    expect(db.isOpen()).toBe(false);
    expect(onDead).toHaveBeenCalledTimes(1);

    // Repeats never reach the dead handle again and do not re-report.
    const callsBefore = (h[method] as ReturnType<typeof vi.fn>).mock.calls.length;
    await expect(op(db)).rejects.toBeInstanceOf(DbLockedError);
    expect((h[method] as ReturnType<typeof vi.fn>).mock.calls.length).toBe(callsBefore);
    expect(onDead).toHaveBeenCalledTimes(1);
  });

  it("after a dead handle the next open() opens a fresh handle that works", async () => {
    const db = new SqlCipherDatabase();
    await db.open(pass());
    handles()[0]!.getAllAsync.mockRejectedValue(npe());
    await expect(db.getAll("SELECT 1")).rejects.toBeInstanceOf(DbLockedError);
    await db.open(pass());
    // open + the native release of the dead object (its own wrapper) + the fresh reopen.
    expect(openCalls()).toBe(3);
    expect(await db.getAll("SELECT 1")).toEqual([{ x: 1 }]);
  });

  it("an ordinary SQL error passes through and keeps the DB open", async () => {
    const db = new SqlCipherDatabase();
    await db.open(pass());
    const onDead = vi.fn();
    db.onDeadHandle(onDead);
    handles()[0]!.runAsync.mockRejectedValueOnce(
      new Error("Call to function 'NativeStatement.runAsync' has been rejected.\n→ Caused by: Error code 19: UNIQUE constraint failed"),
    );
    await expect(db.run("INSERT INTO t VALUES (1)")).rejects.toThrow(/UNIQUE constraint/);
    expect(db.isOpen()).toBe(true);
    expect(onDead).not.toHaveBeenCalled();
  });

  it("unsubscribed listeners are not called; a throwing listener does not break the quiet cancel", async () => {
    const db = new SqlCipherDatabase();
    await db.open(pass());
    const gone = vi.fn();
    const off = db.onDeadHandle(gone);
    off();
    db.onDeadHandle(() => {
      throw new Error("listener bug");
    });
    const other = vi.fn();
    db.onDeadHandle(other);
    handles()[0]!.runAsync.mockRejectedValue(npe());
    await expect(db.run("UPDATE t SET x = 1")).rejects.toBeInstanceOf(DbLockedError);
    expect(gone).not.toHaveBeenCalled();
    expect(other).toHaveBeenCalledTimes(1);
  });

  it("concurrent ops on a dead handle report it once", async () => {
    const db = new SqlCipherDatabase();
    await db.open(pass());
    const onDead = vi.fn();
    db.onDeadHandle(onDead);
    handles()[0]!.getFirstAsync.mockRejectedValue(npe());
    const results = await Promise.allSettled(Array.from({ length: 6 }, () => db.getFirst("SELECT 1")));
    expect(results.every((r) => r.status === "rejected" && r.reason instanceof DbLockedError)).toBe(true);
    expect(onDead).toHaveBeenCalledTimes(1);
  });
});
