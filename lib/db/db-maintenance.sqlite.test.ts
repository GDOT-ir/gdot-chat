/**
 * PERF-16: real SQLite integration test for the SQLCipher runtime tuning pragmas and the
 * idle/background maintenance (FTS5 optimize + WAL TRUNCATE checkpoint).
 *
 * Uses Node's built-in `node:sqlite` (real SQLite engine with FTS5) on a temp FILE database with
 * ONE persistent connection, because the sqlite3 CLI closes the connection after every call and a
 * clean close already removes the -wal file. No SQLCipher here (plain SQLite has no cipher), so
 * the cipher-only pragma is filtered out exactly like lib/db/sqlite-wal.sqlite.test.ts.
 * Fresh temp directory per test, removed afterwards.
 */
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { ConversationStore } from "@/lib/db/conversation-store";
import type { IDatabase, RunResult, SqlParams } from "@/lib/db/database-types";
import {
  DbMaintenanceScheduler,
  FTS_OPTIMIZE_SQL,
  WAL_CHECKPOINT_TRUNCATE_SQL,
} from "@/lib/db/db-maintenance";
import { MigrationRunner } from "@/lib/db/migration-runner";
import { MessageStore } from "@/lib/db/message-store";
import { sqlcipherPostKeyPragmas } from "@/lib/db/sqlcipher-open-pragmas";
import type { LocalMessage } from "@/lib/db/types";

type SqliteModule = typeof import("node:sqlite");
const nodeRequire = createRequire(import.meta.url);
const sqlite: SqliteModule | null = (() => {
  try {
    return nodeRequire("node:sqlite") as SqliteModule;
  } catch {
    return null;
  }
})();

const dirs: string[] = [];
const open: PersistentSqliteDatabase[] = [];
afterEach(async () => {
  for (const db of open.splice(0)) await db.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function toBindable(v: SqlParams[number]): string | number | null | Uint8Array {
  if (typeof v === "boolean") return v ? 1 : 0;
  return v ?? null;
}

/** IDatabase over one long-lived node:sqlite connection to a temp file. */
class PersistentSqliteDatabase implements IDatabase {
  readonly file: string;
  private db: InstanceType<SqliteModule["DatabaseSync"]> | null = null;

  constructor() {
    const dir = mkdtempSync(join(tmpdir(), "gdot-perf16-"));
    dirs.push(dir);
    this.file = join(dir, "gdot-test.db");
  }

  private handle() {
    if (!this.db) throw new Error("DB_LOCKED");
    return this.db;
  }

  async open(): Promise<void> {
    this.db = new sqlite!.DatabaseSync(this.file);
    for (const p of sqlcipherPostKeyPragmas(5000)) {
      if (p.includes("cipher_")) continue;
      this.db.exec(p);
    }
  }
  async close(): Promise<void> {
    this.db?.close();
    this.db = null;
  }
  isOpen(): boolean {
    return this.db !== null;
  }
  async deleteDatabase(): Promise<void> {
    await this.close();
  }
  async run(sql: string, params: SqlParams = []): Promise<RunResult> {
    const r = this.handle().prepare(sql).run(...params.map(toBindable));
    return { changes: Number(r.changes), lastInsertRowId: Number(r.lastInsertRowid) };
  }
  async getAll<T>(sql: string, params: SqlParams = []): Promise<T[]> {
    return this.handle().prepare(sql).all(...params.map(toBindable)) as T[];
  }
  async getFirst<T>(sql: string, params: SqlParams = []): Promise<T | null> {
    return ((await this.getAll<T>(sql, params))[0] ?? null) as T | null;
  }
  async withTransaction<T>(fn: () => Promise<T>): Promise<T> {
    this.handle().exec("BEGIN IMMEDIATE");
    try {
      const r = await fn();
      this.handle().exec("COMMIT");
      return r;
    } catch (e) {
      this.handle().exec("ROLLBACK");
      throw e;
    }
  }

  walSize(): number {
    const wal = `${this.file}-wal`;
    return existsSync(wal) ? statSync(wal).size : 0;
  }

  async pragmaValue(name: string): Promise<unknown> {
    const row = await this.getFirst<Record<string, unknown>>(`PRAGMA ${name}`);
    return row ? Object.values(row)[0] : undefined;
  }
}

async function freshDb(migrate = true): Promise<PersistentSqliteDatabase> {
  const db = new PersistentSqliteDatabase();
  open.push(db);
  await db.open();
  if (migrate) await new MigrationRunner().runMigrations(db);
  return db;
}

function makeMessage(conversationId: string, plaintext: string, createdAt: number): LocalMessage {
  return {
    id: `msg-${randomUUID()}`,
    clientId: `cli-${randomUUID()}`,
    conversationId,
    direction: "incoming",
    kind: "text",
    plaintext,
    ciphertext: new Uint8Array([1, 2, 3, 4]),
    messageType: 2,
    status: "delivered",
    senderDeviceId: "dev-1",
    senderUserId: "user-1",
    createdAt,
  };
}

async function seedConversation(db: PersistentSqliteDatabase): Promise<string> {
  const convId = `conv-${randomUUID()}`;
  await new ConversationStore(db).upsert({
    id: convId,
    peerUserId: `peer-${randomUUID()}`,
    peerUsername: "alice",
    peerDeviceId: "dev-a",
    lastMessagePreview: "",
    lastMessageAt: 1000,
    unreadCount: 0,
  });
  return convId;
}

describe.skipIf(!sqlite)("PERF-16 SQLCipher runtime pragmas on real SQLite", () => {
  it("every post-key pragma takes effect on the open connection", async () => {
    const db = await freshDb(false);
    expect(await db.pragmaValue("cache_size")).toBe(-16000);
    expect(await db.pragmaValue("temp_store")).toBe(2); // MEMORY
    expect(await db.pragmaValue("wal_autocheckpoint")).toBe(1000);
    expect(await db.pragmaValue("secure_delete")).toBe(1);
    expect(await db.pragmaValue("foreign_keys")).toBe(1);
    expect(String(await db.pragmaValue("journal_mode")).toLowerCase()).toBe("wal");
    expect(await db.pragmaValue("busy_timeout")).toBe(5000);
  });

  it("wal_autocheckpoint = 1000 takes effect whether issued before or after journal_mode = WAL", async () => {
    const pragmas = sqlcipherPostKeyPragmas(5000);
    expect(pragmas.indexOf("PRAGMA wal_autocheckpoint = 1000")).toBeLessThan(
      pragmas.indexOf("PRAGMA journal_mode = WAL"),
    );
    expect(pragmas[pragmas.length - 1]).toBe("PRAGMA journal_mode = WAL");
    for (const order of [
      ["PRAGMA wal_autocheckpoint = 1000", "PRAGMA journal_mode = WAL"],
      ["PRAGMA journal_mode = WAL", "PRAGMA wal_autocheckpoint = 1000"],
    ]) {
      const db = new PersistentSqliteDatabase();
      open.push(db);
      await db.open();
      for (const p of order) await db.run(p);
      expect(await db.pragmaValue("wal_autocheckpoint"), order.join(" -> ")).toBe(1000);
    }
  });
});

describe.skipIf(!sqlite)("PERF-16 maintenance on a real messages + messages_fts (trigram) database", () => {
  it("optimizes FTS5, keeps Persian and English substring search exact, and truncates -wal to 0 bytes", async () => {
    const db = await freshDb();
    const store = new MessageStore(db);
    const convId = await seedConversation(db);

    const persian = makeMessage(convId, "رفتم کتابخانه دانشگاه تهران", 1000);
    const english = makeMessage(convId, "Meeting about the quarterly roadmap", 2000);
    const edited = makeMessage(convId, "old draft text about pizza", 3000);
    const deleted = makeMessage(convId, "disappearing secret pineapple", 4000);
    for (const m of [persian, english, edited, deleted]) await store.insert(m);
    // Churn that fragments the FTS index: edits, deletes, and many inserts.
    await db.run("UPDATE messages SET plaintext = ? WHERE id = ?", ["new draft text about sushi", edited.id]);
    await store.delete(deleted.id);
    for (let i = 0; i < 300; i++) {
      await store.insert(makeMessage(convId, `پیام شماره ${i} filler message body ${randomUUID()}`, 5000 + i));
    }

    expect(db.walSize()).toBeGreaterThan(0);

    const executed: string[] = [];
    const spy: IDatabase = Object.assign(Object.create(db) as IDatabase, {
      run: async (sql: string, params?: SqlParams) => {
        executed.push(sql);
        return db.run(sql, params);
      },
      isOpen: () => db.isOpen(),
      getFirst: <T,>(sql: string, params?: SqlParams) => db.getFirst<T>(sql, params),
    });
    const scheduler = new DbMaintenanceScheduler({ now: () => 1_000_000 });
    expect(await scheduler.run(spy)).toEqual({ ranWalCheckpoint: true, ranFtsOptimize: true });
    expect(executed.indexOf(FTS_OPTIMIZE_SQL)).toBeGreaterThanOrEqual(0);
    expect(executed.indexOf(FTS_OPTIMIZE_SQL)).toBeLessThan(executed.indexOf(WAL_CHECKPOINT_TRUNCATE_SQL));

    // -wal truncated to 0 bytes on disk.
    expect(db.walSize()).toBe(0);

    // FTS5 index still consistent with the content table.
    await expect(db.run("INSERT INTO messages_fts(messages_fts) VALUES ('integrity-check')")).resolves.toBeDefined();

    // Persian + English substring search unchanged.
    expect((await store.searchMessages({ query: "خانه" })).map((m) => m.id)).toEqual([persian.id]);
    expect((await store.searchMessages({ query: "دانشگاه" })).map((m) => m.id)).toEqual([persian.id]);
    expect((await store.searchMessages({ query: "quarterly" })).map((m) => m.id)).toEqual([english.id]);
    expect((await store.searchMessages({ query: "sushi" })).map((m) => m.id)).toEqual([edited.id]);
    expect(await store.searchMessages({ query: "pizza" })).toEqual([]);
    expect(await store.searchMessages({ query: "pineapple" })).toEqual([]);

    // Data survived the checkpoint (readable from the main file).
    expect((await db.getFirst<{ c: number }>("SELECT count(*) AS c FROM messages"))?.c).toBe(303);
  });

  it("pre-migration database (no messages_fts) still checkpoints and truncates -wal without error", async () => {
    const db = await freshDb(false);
    await db.run("CREATE TABLE t(a TEXT)");
    for (let i = 0; i < 50; i++) await db.run("INSERT INTO t VALUES (?)", [`row ${i} ${randomUUID()}`]);
    expect(db.walSize()).toBeGreaterThan(0);
    const scheduler = new DbMaintenanceScheduler({ now: () => 1 });
    expect(await scheduler.run(db)).toEqual({ ranWalCheckpoint: true, ranFtsOptimize: true });
    expect(db.walSize()).toBe(0);
  });

  it("closed connection: maintenance no-ops without throwing", async () => {
    const db = await freshDb();
    await db.close();
    const scheduler = new DbMaintenanceScheduler({ now: () => 1 });
    expect(await scheduler.run(db)).toEqual({ ranWalCheckpoint: false, ranFtsOptimize: false, skippedReason: "closed" });
  });
});
