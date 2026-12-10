/**
 * SqlCipherDatabase native-handle lifecycle against a fake expo-sqlite that models the real
 * reference-counted native cache (lib/test/fake-expo-sqlite.ts): deleteDatabaseAsync fails with
 * "currently open" while any reference is cached, closeAsync releases ONE reference, and a GC'd
 * wrapper kills the binding without releasing. Regression suite for "Registration failed … Unable
 * to delete database … currently open". Every test builds its own instances and resets the fake.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

import { fakeExpoSqlite as fake } from "@/lib/test/fake-expo-sqlite";

import { DB_NAME } from "./constants";
import {
  DELETE_MAX_ATTEMPTS,
  FORCE_RELEASE_MAX_CLOSES,
  SqlCipherDatabase,
} from "./database.native";
import { DbLockedError, NativeDatabaseStillOpenError } from "./db-errors";

vi.mock("expo-sqlite", async () => (await import("@/lib/test/fake-expo-sqlite")).fakeExpoSqlite.module);
vi.mock("./migration-runner", () => ({
  MigrationRunner: class {
    async runMigrations() {}
  },
}));

const pass = () => `pass-${crypto.randomUUID()}`;
const SINGLETON_KEY = "__gdotSqlCipherDatabase__";

beforeEach(() => {
  fake.reset();
  delete (globalThis as Record<string, unknown>)[SINGLETON_KEY];
});

describe("deleteDatabase releases leftover native references (bounded)", () => {
  it("plain open → delete: closes, deletes, nothing cached", async () => {
    const db = new SqlCipherDatabase();
    await db.open(pass());
    await db.deleteDatabase();
    expect(fake.cache).toHaveLength(0);
    expect(fake.fileExists).toBe(false);
    expect(db.isOpen()).toBe(false);
    expect(fake.deleteCalls).toBe(1);
  });

  it("two instances (Fast Refresh duplicate) hold the file: the old code failed here, delete now succeeds", async () => {
    const a = new SqlCipherDatabase();
    const b = new SqlCipherDatabase();
    await a.open(pass());
    await b.open(pass());
    expect(fake.refCount).toBe(2);

    await a.deleteDatabase();

    expect(fake.cache).toHaveLength(0);
    expect(fake.fileExists).toBe(false);
    expect(a.isOpen()).toBe(false);
    // The other instance's handle was released natively too; it reopens cleanly afterwards.
    fake.fileExists = true;
    await b.close().catch(() => undefined);
    await a.open(pass());
    expect(a.isOpen()).toBe(true);
    expect(fake.liveCount).toBe(1);
  });

  it("a leftover reference with no instance holding it (orphaned wrapper) does not block delete", async () => {
    await fake.module.openDatabaseAsync(DB_NAME); // leaked: nobody will ever close it
    const db = new SqlCipherDatabase();
    await db.deleteDatabase();
    expect(fake.cache).toHaveLength(0);
    expect(fake.fileExists).toBe(false);
  });

  it("a delete on a closed, clean database makes exactly one native delete call", async () => {
    const db = new SqlCipherDatabase();
    await db.open(pass());
    await db.close();
    fake.closeCalls = 0;
    await db.deleteDatabase();
    expect(fake.deleteCalls).toBe(1);
    expect(fake.closeCalls).toBe(0);
  });

  it("a missing file counts as deleted (fresh install)", async () => {
    fake.fileExists = false;
    await expect(new SqlCipherDatabase().deleteDatabase()).resolves.toBeUndefined();
  });

  it("an unrelated native error is thrown at once, without force-release loops", async () => {
    fake.deleteError = new Error("EIO: disk failure");
    await expect(new SqlCipherDatabase().deleteDatabase()).rejects.toThrow("EIO");
    expect(fake.deleteCalls).toBe(1);
    expect(fake.openCalls).toBe(0);
  });

  it("is bounded: references that cannot be released end in NativeDatabaseStillOpenError", async () => {
    const db = new SqlCipherDatabase();
    await db.open(pass());
    fake.cache[0]!.refCount = 10_000; // far more leftovers than any bounded release can drain
    const err = await db.deleteDatabase().catch((e: unknown) => e);

    expect(err).toBeInstanceOf(NativeDatabaseStillOpenError);
    expect((err as NativeDatabaseStillOpenError).code).toBe("DB_STILL_OPEN");
    expect((err as NativeDatabaseStillOpenError).attempts).toBe(DELETE_MAX_ATTEMPTS);
    expect((err as Error).message).toMatch(/Close Gdot Chat completely/);
    expect(fake.deleteCalls).toBe(DELETE_MAX_ATTEMPTS);
    // 1 close + at most FORCE_RELEASE_MAX_CLOSES per forced release (attempts 2..N)
    expect(fake.closeCalls).toBeLessThanOrEqual(1 + FORCE_RELEASE_MAX_CLOSES * (DELETE_MAX_ATTEMPTS - 1));
    expect(fake.fileExists).toBe(true);
  });

  it("only ever touches the app's own database file", async () => {
    const a = new SqlCipherDatabase();
    const b = new SqlCipherDatabase();
    await a.open(pass());
    await b.open(pass());
    await a.deleteDatabase();
    expect(new Set(fake.openNames)).toEqual(new Set([DB_NAME]));
    expect(new Set(fake.deleteNames)).toEqual(new Set([DB_NAME]));
  });
});

describe("closeAsync failure keeps the JS handle (retry works)", () => {
  it("one rejection is retried inside close(); the DB ends closed", async () => {
    const db = new SqlCipherDatabase();
    await db.open(pass());
    fake.closeFailures.push(new Error("transient"));
    await db.close();
    expect(db.isOpen()).toBe(false);
    expect(fake.cache).toHaveLength(0);
  });

  it("two rejections surface; the handle is kept, so the next close() closes it", async () => {
    const db = new SqlCipherDatabase();
    await db.open(pass());
    fake.closeFailures.push(new Error("busy 1"), new Error("busy 2"));
    await expect(db.close()).rejects.toThrow("busy 2");
    expect(db.isOpen()).toBe(true); // not forgotten while native is still open
    expect(fake.refCount).toBe(1);

    await db.close();
    expect(db.isOpen()).toBe(false);
    expect(fake.cache).toHaveLength(0);
  });

  it("after a failed close the same handle can be used again by open()", async () => {
    const db = new SqlCipherDatabase();
    await db.open(pass());
    fake.closeFailures.push(new Error("busy 1"), new Error("busy 2"));
    await expect(db.close()).rejects.toThrow();
    const opens = fake.openCalls;
    await db.open(pass());
    expect(fake.openCalls).toBe(opens); // reused, no second native reference
    expect(await db.getFirst("SELECT 1")).toEqual({ c: 1 });
  });

  it("deleteDatabase survives a close that keeps failing (force-release frees it)", async () => {
    const db = new SqlCipherDatabase();
    await db.open(pass());
    fake.closeFailures.push(new Error("busy 1"), new Error("busy 2"));
    await db.deleteDatabase();
    expect(fake.cache).toHaveLength(0);
    expect(fake.fileExists).toBe(false);
    expect(db.isOpen()).toBe(false);
  });

  it("a close on an already-closed native object is treated as closed and drains the cache", async () => {
    const db = new SqlCipherDatabase();
    await db.open(pass());
    fake.cache[0]!.refCount = 3;
    fake.cache[0]!.isClosed = true; // native closed behind our back
    await db.close();
    expect(db.isOpen()).toBe(false);
  });
});

describe("dead native handle is released so the next open() truly reopens", () => {
  it("GC'd wrapper: next open() gets a FRESH native object, not the cached closed one, and ops work", async () => {
    const db = new SqlCipherDatabase();
    await db.open(pass());
    const firstNativeId = fake.cache[0]!.id;
    fake.gc(fake.wrappers[0]!);

    await expect(db.getFirst("SELECT 1")).rejects.toBeInstanceOf(DbLockedError);
    expect(db.isOpen()).toBe(false);
    expect(fake.cache).toHaveLength(0); // the cached dead object was released

    await db.open(pass());
    expect(fake.cache[0]!.id).not.toBe(firstNativeId);
    expect(await db.getFirst("SELECT 1")).toEqual({ c: 1 });
    expect(fake.liveCount).toBe(1);
  });

  it("an open() racing the release waits for it (never gets the dead object)", async () => {
    const db = new SqlCipherDatabase();
    await db.open(pass());
    fake.gc(fake.wrappers[0]!);
    const failing = db.getFirst("SELECT 1").catch((e: unknown) => e);
    // The moment the dead handle is dropped (release still running), a caller opens again.
    while (db.isOpen()) await Promise.resolve();
    const reopening = db.open(pass());
    expect(await failing).toBeInstanceOf(DbLockedError);
    await reopening;
    expect(await db.getFirst("SELECT 1")).toEqual({ c: 1 });
  });

  it("dead handle that also has an extra leaked reference is fully released", async () => {
    const db = new SqlCipherDatabase();
    await db.open(pass());
    await fake.module.openDatabaseAsync(DB_NAME); // leaked duplicate reference
    fake.gc(fake.wrappers[0]!);
    await expect(db.run("UPDATE t SET x = 1")).rejects.toBeInstanceOf(DbLockedError);
    expect(fake.cache).toHaveLength(0);
    await db.open(pass());
    expect(fake.liveCount).toBe(1);
  });

  it("after a dead handle, deleteDatabase works", async () => {
    const db = new SqlCipherDatabase();
    await db.open(pass());
    fake.gc(fake.wrappers[0]!);
    await expect(db.getAll("SELECT 1")).rejects.toBeInstanceOf(DbLockedError);
    await db.deleteDatabase();
    expect(fake.cache).toHaveLength(0);
    expect(fake.fileExists).toBe(false);
  });

  it("dead handle without a reopen in between: delete still succeeds when the dead object is cached", async () => {
    const db = new SqlCipherDatabase();
    await db.open(pass());
    fake.gc(fake.wrappers[0]!);
    // The handle died, nobody has used it yet: close() maps the NPE on closeAsync to "released".
    const opens = fake.openCalls;
    await db.close();
    expect(fake.openCalls).toBe(opens + 1); // the release wrapper that makes sure nothing stays cached
    await db.deleteDatabase();
    expect(fake.cache).toHaveLength(0);
  });

  it("close() on a dead handle that still has a leaked reference leaves a cached dead object: open() recovers by itself", async () => {
    const db = new SqlCipherDatabase();
    await db.open(pass());
    await fake.module.openDatabaseAsync(DB_NAME); // leaked duplicate reference
    fake.gc(fake.wrappers[0]!);
    await db.close(); // releases one reference only; the dead object stays cached
    expect(fake.cache).toHaveLength(1);

    await db.open(pass()); // first attempt gets the dead object, drains it, retries once
    expect(await db.getFirst("SELECT 1")).toEqual({ c: 1 });
    expect(fake.cache).toHaveLength(1);
    expect(fake.cache[0]!.bindingDead).toBe(false);
    await db.deleteDatabase();
    expect(fake.cache).toHaveLength(0);
  });

  it("a second open attempt that is dead again fails instead of looping", async () => {
    const db = new SqlCipherDatabase();
    fake.failSql = (sql) => {
      if (sql === "PRAGMA secure_delete") throw new Error("Call to function 'NativeDatabase.prepareAsync' has been rejected.\n→ Caused by: java.lang.NullPointerException");
    };
    await expect(db.open(pass())).rejects.toThrow(/NullPointerException/);
    expect(fake.openCalls).toBeLessThanOrEqual(5);
    expect(db.isOpen()).toBe(false);
    expect(fake.cache).toHaveLength(0);
  });
});

describe("one SqlCipherDatabase survives module re-evaluation (Fast Refresh)", () => {
  const freshRegistry = () => {
    vi.resetModules();
    delete (globalThis as Record<string, unknown>)[SINGLETON_KEY];
  };

  it("re-importing the module returns the same instance, with the new code, still open", async () => {
    freshRegistry();
    const first = await import("./database.native");
    const instance = first.sqlCipherDatabase;
    await instance.open(pass());
    expect(fake.openCalls).toBe(1);

    vi.resetModules(); // Fast Refresh: the module (and every importer) is evaluated again
    const second = await import("./database.native");

    expect(second.SqlCipherDatabase).not.toBe(first.SqlCipherDatabase); // really a new module
    expect(second.sqlCipherDatabase).toBe(instance);
    expect(Object.getPrototypeOf(instance)).toBe(second.SqlCipherDatabase.prototype);
    expect(instance.isOpen()).toBe(true);
    await second.sqlCipherDatabase.open(pass());
    expect(fake.openCalls).toBe(1); // no second native reference
    expect(fake.refCount).toBe(1);

    await second.sqlCipherDatabase.deleteDatabase();
    expect(fake.cache).toHaveLength(0);
  });

  it("importers all get the same instance (getSqlCipherDatabase)", async () => {
    freshRegistry();
    const m = await import("./database.native");
    expect(m.getSqlCipherDatabase()).toBe(m.sqlCipherDatabase);
    expect(m.getSqlCipherDatabase()).toBe(m.getSqlCipherDatabase());
  });
});
