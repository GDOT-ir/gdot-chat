/**
 * PERF-28 (Option 3): SQLCipher migration 038 — sort indexes on conversations and local_groups,
 * plus external-content FTS5 unicode61 word-prefix index (messages_fts_words) for 1-2 char search.
 * Covers 037->038 upgrade backfill, EXPLAIN QUERY PLAN, short Persian/English prefix search,
 * trigger sync (insert/update/delete/expire), FTS optimize, and database wipe cleanup.
 */
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";

import { ConversationStore } from "@/lib/db/conversation-store";
import { FTS_WORDS_OPTIMIZE_SQL, runDbMaintenance, DbMaintenanceScheduler } from "@/lib/db/db-maintenance";
import { GroupStore } from "@/lib/db/group-store";
import { buildFts5PrefixQuery, MessageStore } from "@/lib/db/message-store";
import { LATEST_MIGRATION_VERSION, MigrationRunner } from "@/lib/db/migration-runner";
import { MIGRATION_038_SQL } from "@/lib/db/migrations/038-perf-indexes-and-fts-words";
import { splitStatements } from "@/lib/db/sql-utils";
import type { LocalMessage } from "@/lib/db/types";
import { SqliteCliDatabase } from "@/lib/test/sqlite-cli-database";

const hasSqlite = (() => { try { execFileSync("sqlite3", ["--version"], { stdio: "ignore" }); return true; } catch { return false; } })();

function makeMsg(conversationId: string, plaintext: string, createdAt: number): LocalMessage {
  return {
    id: randomUUID(),
    clientId: randomUUID(),
    conversationId,
    direction: "incoming",
    kind: "text",
    plaintext,
    status: "delivered",
    senderDeviceId: "dev-1",
    senderUserId: "user-1",
    createdAt,
  };
}

async function planText(db: SqliteCliDatabase, sql: string, params: (string | number | Uint8Array | null)[] = []) {
  const rows = await db.getAll<{ detail: string }>(`EXPLAIN QUERY PLAN ${sql}`, params);
  return rows.map((r) => r.detail).join("\n");
}

describe("buildFts5PrefixQuery (PERF-28)", () => {
  it("wraps terms in double quotes with trailing prefix wildcard and escapes inner quotes", () => {
    expect(buildFts5PrefixQuery("ab")).toBe('"ab"*');
    expect(buildFts5PrefixQuery("سل")).toBe('"سل"*');
    expect(buildFts5PrefixQuery('a"')).toBe('"a"""*');
  });
});

describe.skipIf(!hasSqlite)("migration 038 — PERF-28 Option 3 (indexes + messages_fts_words)", () => {
  const openDbs: SqliteCliDatabase[] = [];

  afterEach(async () => {
    while (openDbs.length > 0) {
      const db = openDbs.pop()!;
      await db.deleteDatabase().catch(() => undefined);
    }
  });

  async function openAt(upTo?: number): Promise<SqliteCliDatabase> {
    const db = new SqliteCliDatabase();
    openDbs.push(db);
    await db.open();
    await new MigrationRunner().runMigrations(db, upTo !== undefined ? { upTo } : undefined);
    return db;
  }

  it("parses cleanly with splitStatements", () => {
    const stmts = splitStatements(MIGRATION_038_SQL);
    expect(stmts).toHaveLength(7);
    expect(stmts[0]).toMatch(/CREATE INDEX IF NOT EXISTS idx_conversations_last_message_at/i);
    expect(stmts[1]).toMatch(/CREATE INDEX IF NOT EXISTS idx_local_groups_last_message_created/i);
    expect(stmts[2]).toMatch(/CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts_words/i);
    expect(stmts[6]).toBe("INSERT INTO messages_fts_words(messages_fts_words) VALUES ('rebuild')");
  });

  it("upgrades seeded 037 DB to 038 with backfill, idempotency, and index query plans", async () => {
    expect(LATEST_MIGRATION_VERSION).toBeGreaterThanOrEqual(38);
    const db = await openAt(37);
    const convStore = new ConversationStore(db);
    const groupStore = new GroupStore(db);
    const msgStore = new MessageStore(db);

    const c1 = randomUUID();
    const c2 = randomUUID();
    const g1 = randomUUID();
    const g2 = randomUUID();
    await convStore.upsert({ id: c1, peerUserId: randomUUID(), peerUsername: "alice", peerDeviceId: "d1", lastMessagePreview: "old", lastMessageAt: 100, unreadCount: 0 });
    await convStore.upsert({ id: c2, peerUserId: randomUUID(), peerUsername: "bob", peerDeviceId: "d2", lastMessagePreview: "new", lastMessageAt: 200, unreadCount: 0 });
    await groupStore.upsertGroup({ id: g1, encryptedMetadata: null, createdByUserId: "u1", createdAt: 10, myRole: "owner", lastMessagePreview: "", lastMessageAt: 100, unreadCount: 0 });
    await groupStore.upsertGroup({ id: g2, encryptedMetadata: null, createdByUserId: "u1", createdAt: 20, myRole: "owner", lastMessagePreview: "", lastMessageAt: 100, unreadCount: 0 });

    const seededEn = makeMsg(c1, "abacus alpha pre-migration", 1000);
    const seededFa = makeMsg(c2, "سلام دوستان عزیز", 2000);
    await msgStore.insert(seededEn);
    await msgStore.insert(seededFa);

    // Run 037 -> 038 and re-run for idempotency.
    const runner = new MigrationRunner();
    await runner.runMigrations(db);
    await runner.runMigrations(db);

    // Sort order preserved and uses new indexes (no TEMP B-TREE sort).
    expect((await convStore.listAll()).map((c) => c.id)).toEqual([c2, c1]);
    expect((await groupStore.listGroups()).map((g) => g.id)).toEqual([g2, g1]);

    const convPlan = await planText(db, "SELECT * FROM conversations ORDER BY last_message_at DESC");
    expect(convPlan).toContain("idx_conversations_last_message_at");
    expect(convPlan).not.toMatch(/TEMP B-TREE/i);

    const groupPlan = await planText(
      db,
      "SELECT g.*, s.epoch AS gm_epoch, s.confirmed AS gm_confirmed FROM local_groups g LEFT JOIN group_membership_state s ON s.group_id = g.id ORDER BY g.last_message_at DESC, g.created_at DESC",
    );
    expect(groupPlan).toContain("idx_local_groups_last_message_created");
    expect(groupPlan).not.toMatch(/TEMP B-TREE/i);

    // Short search query plan uses messages_fts_words virtual table (not SCAN messages).
    const shortPlan = await planText(
      db,
      "SELECT m.id FROM messages_fts_words JOIN messages m ON m.rowid = messages_fts_words.rowid WHERE messages_fts_words MATCH ? ORDER BY m.created_at DESC, m.rowid DESC LIMIT 20 OFFSET 0",
      ['"ab"*'],
    );
    expect(shortPlan).toContain("messages_fts_words VIRTUAL TABLE");
    expect(shortPlan).not.toMatch(/^SCAN (?:TABLE )?m\b/m);

    // Backfilled rows are immediately searchable.
    expect((await msgStore.searchMessages({ query: "ab" })).map((m) => m.id)).toEqual([seededEn.id]);
    expect((await msgStore.searchMessages({ query: "سل" })).map((m) => m.id)).toEqual([seededFa.id]);
    await db.run("INSERT INTO messages_fts_words(messages_fts_words) VALUES ('integrity-check')");
  });

  it("handles 1-char and 2-char Persian/English word-prefix search, ZWNJ, scoping, ordering, and safe punctuation", async () => {
    const db = await openAt();
    const convStore = new ConversationStore(db);
    const groupStore = new GroupStore(db);
    const msgStore = new MessageStore(db);
    const dm = randomUUID();
    const grp = randomUUID();
    await convStore.upsert({ id: dm, peerUserId: randomUUID(), peerUsername: "sara", peerDeviceId: "d1", lastMessagePreview: "", lastMessageAt: 1, unreadCount: 0 });
    await groupStore.upsertGroup({ id: grp, encryptedMetadata: null, createdByUserId: "u1", createdAt: 1, myRole: "owner", lastMessagePreview: "", lastMessageAt: 1, unreadCount: 0 });

    const m1 = makeMsg(dm, "abacus cab hello", 100);
    const m2 = makeMsg(grp, "absolute go! fast?", 200);
    const m3 = makeMsg(dm, "می\u200cروم به کتاب\u200cخانه", 300);
    const m4 = makeMsg(grp, "سلام علی، خوبی؟", 400);
    const m5 = makeMsg(dm, "café latte", 500);
    for (const m of [m1, m2, m3, m4, m5]) await msgStore.insert(m);

    // Word-prefix semantics: matches start of words ('abacus', 'absolute'), not mid-word ('cab').
    expect((await msgStore.searchMessages({ query: "ab" })).map((m) => m.id)).toEqual([m2.id, m1.id]);
    expect((await msgStore.searchMessages({ query: "ab", conversationId: dm })).map((m) => m.id)).toEqual([m1.id]);
    expect((await msgStore.searchMessages({ query: "ab", conversationId: grp })).map((m) => m.id)).toEqual([m2.id]);
    expect((await msgStore.searchMessages({ query: "ca", limit: 1 })).map((m) => m.id)).toEqual([m5.id]);
    expect((await msgStore.searchMessages({ query: "ca", limit: 1, offset: 1 })).map((m) => m.id)).toEqual([m1.id]);

    // 1-char and 2-char Persian search (ZWNJ separates words cleanly).
    expect((await msgStore.searchMessages({ query: "می" })).map((m) => m.id)).toEqual([m3.id]);
    expect((await msgStore.searchMessages({ query: "رو" })).map((m) => m.id)).toEqual([m3.id]);
    expect((await msgStore.searchMessages({ query: "خا" })).map((m) => m.id)).toEqual([m3.id]);
    expect((await msgStore.searchMessages({ query: "کت" })).map((m) => m.id)).toEqual([m3.id]);
    expect((await msgStore.searchMessages({ query: "س" })).map((m) => m.id)).toEqual([m4.id]);
    expect((await msgStore.searchMessages({ query: "عل" })).map((m) => m.id)).toEqual([m4.id]);
    expect((await msgStore.searchMessages({ query: "خو" })).map((m) => m.id)).toEqual([m4.id]);

    // Latin diacritics folded via remove_diacritics 2.
    expect((await msgStore.searchMessages({ query: "ca" })).map((m) => m.id)).toEqual([m5.id, m1.id]);

    // Punctuation/quote operators never throw syntax errors.
    for (const q of ['"', '""', "*", "^", ":", "-", "!", "%", "_"]) {
      expect(await msgStore.searchMessages({ query: q })).toEqual([]);
    }
  });

  it("stays synchronized on insert, status update, plaintext edit, and delete/expire with zero leftovers", async () => {
    const db = await openAt();
    const convStore = new ConversationStore(db);
    const msgStore = new MessageStore(db);
    const convId = randomUUID();
    await convStore.upsert({ id: convId, peerUserId: randomUUID(), peerUsername: "ali", peerDeviceId: "d1", lastMessagePreview: "", lastMessageAt: 1, unreadCount: 0 });

    const secretMsg = makeMsg(convId, "zxq secret token", 1000);
    await msgStore.insert(secretMsg);
    expect((await msgStore.searchMessages({ query: "zx" })).map((m) => m.id)).toEqual([secretMsg.id]);

    // Status update preserves index entry.
    await msgStore.updateStatus(secretMsg.id, "read");
    expect((await msgStore.searchMessages({ query: "zx" })).map((m) => m.id)).toEqual([secretMsg.id]);

    // Plaintext update (edit or disappearing seal) removes old tokens and indexes new tokens.
    await msgStore.updatePlaintext(secretMsg.id, "qwe updated");
    expect(await msgStore.searchMessages({ query: "zx" })).toEqual([]);
    expect((await msgStore.searchMessages({ query: "qw" })).map((m) => m.id)).toEqual([secretMsg.id]);

    // Delete (disappearing expiry) leaves zero rows in messages_fts_words and passes integrity-check.
    await msgStore.delete(secretMsg.id);
    expect(await msgStore.searchMessages({ query: "qw" })).toEqual([]);
    expect(await db.getAll("SELECT rowid FROM messages_fts_words")).toEqual([]);
    await db.run("INSERT INTO messages_fts_words(messages_fts_words) VALUES ('integrity-check')");

    // Maintenance optimize runs cleanly against messages_fts_words.
    await db.run(FTS_WORDS_OPTIMIZE_SQL);
    const sched = new DbMaintenanceScheduler();
    const maint = await sched.run(db, { force: true });
    expect(maint.ranFtsOptimize).toBe(true);
    void runDbMaintenance;
  });

  it("deleteDatabase removes the DB file containing messages_fts_words (wipe/sign-out/duress parity)", async () => {
    const db = await openAt();
    const convStore = new ConversationStore(db);
    const msgStore = new MessageStore(db);
    const convId = randomUUID();
    await convStore.upsert({ id: convId, peerUserId: randomUUID(), peerUsername: "reza", peerDeviceId: "d1", lastMessagePreview: "", lastMessageAt: 1, unreadCount: 0 });
    await msgStore.insert(makeMsg(convId, "kp confidential", 1000));
    expect(await msgStore.searchMessages({ query: "kp" })).toHaveLength(1);
    await db.deleteDatabase();
    expect(db.isOpen()).toBe(false);
    openDbs.pop();
  });
});
