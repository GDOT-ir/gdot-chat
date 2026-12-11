/**
 * WAL mode on the SQLCipher database (milestone 2): journal_mode = WAL is set on every open
 * after the key and after secure_delete (which stays ON), the open does not fail if a driver
 * refuses WAL, and deleting the database also removes its -wal / -shm side files (expo-sqlite
 * deletes only the main file; a leftover hot WAL would be replayed into the next database).
 * Every test resets the fake native layer and builds its own instance.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

import { fakeExpoSqlite as fake } from "@/lib/test/fake-expo-sqlite";

import { DB_NAME } from "./constants";
import { DELETE_MAX_ATTEMPTS, FORCE_RELEASE_MAX_CLOSES, SqlCipherDatabase } from "./database.native";
import { NativeDatabaseStillOpenError } from "./db-errors";

vi.mock("expo-sqlite", async () => (await import("@/lib/test/fake-expo-sqlite")).fakeExpoSqlite.module);
vi.mock("./migration-runner", () => ({
  MigrationRunner: class {
    async runMigrations() {}
  },
}));

const pass = () => `pass-${crypto.randomUUID()}`;

beforeEach(() => {
  fake.reset();
  delete (globalThis as Record<string, unknown>).__gdotSqlCipherDatabase__;
});

describe("journal_mode = WAL on open", () => {
  it("is issued after PRAGMA key, after secure_delete = ON and busy_timeout", async () => {
    const db = new SqlCipherDatabase(async () => 0);
    await db.open(pass());
    const log = fake.sqlLog;
    const key = log.findIndex((s) => s.startsWith("PRAGMA key"));
    const secure = log.indexOf("PRAGMA secure_delete = ON");
    const busy = log.findIndex((s) => s.startsWith("PRAGMA busy_timeout"));
    const wal = log.indexOf("PRAGMA journal_mode = WAL");
    expect(key).toBeGreaterThanOrEqual(0);
    expect(secure).toBeGreaterThan(key);
    expect(busy).toBeGreaterThan(secure);
    expect(wal).toBeGreaterThan(busy);
    // The mode is read back (diagnostics only).
    expect(log).toContain("PRAGMA journal_mode");
    await db.close();
  });

  it("a driver that keeps another journal mode still opens (WAL is a speed-up, not security)", async () => {
    // The fake answers `PRAGMA journal_mode` with a non-wal row.
    const db = new SqlCipherDatabase(async () => 0);
    await expect(db.open(pass())).resolves.toBeUndefined();
    expect(db.isOpen()).toBe(true);
    await db.close();
  });
});

describe("deleteDatabase removes WAL side files", () => {
  it("after the main file is deleted, removes -wal / -shm of the app database", async () => {
    const removed: string[] = [];
    const db = new SqlCipherDatabase(async (name) => {
      expect(fake.fileExists).toBe(false); // main file already gone
      removed.push(name);
      return 2;
    });
    await db.open(pass());
    await db.deleteDatabase();
    expect(removed).toEqual([DB_NAME]);
  });

  it("main file already missing (e.g. crash left only the log): side files are still removed", async () => {
    const remover = vi.fn(async () => 1);
    const db = new SqlCipherDatabase(remover);
    fake.fileExists = false;
    await db.deleteDatabase();
    expect(remover).toHaveBeenCalledWith(DB_NAME);
  });

  it("a remover that throws never fails the wipe", async () => {
    const db = new SqlCipherDatabase(async () => {
      throw new Error("fs exploded");
    });
    await db.open(pass());
    await expect(db.deleteDatabase()).resolves.toBeUndefined();
    expect(fake.fileExists).toBe(false);
  });

  it("while the database is still open natively, side files are left alone (the live log is in use)", async () => {
    const remover = vi.fn(async () => 0);
    const db = new SqlCipherDatabase(remover);
    await db.open(pass());
    // More leftover native references than the bounded force-release can close.
    for (let i = 0; i < DELETE_MAX_ATTEMPTS * FORCE_RELEASE_MAX_CLOSES + 10; i++) {
      await fake.module.openDatabaseAsync(DB_NAME);
    }
    await expect(db.deleteDatabase()).rejects.toBeInstanceOf(NativeDatabaseStillOpenError);
    expect(fake.fileExists).toBe(true);
    expect(remover).not.toHaveBeenCalled();
  });
});
