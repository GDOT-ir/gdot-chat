/**
 * PERF-07 (Option 2): SQLite FTS5 trigram migration 029, trigger sync, safe query escaping,
 * 1-2 char LIKE fallback, 1:1 + group search parity, config guards, and secure_delete check.
 * Uses isolated fresh SQLite databases and unique fixture IDs per test.
 */
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { ConversationStore } from "@/lib/db/conversation-store";
import { GroupStore } from "@/lib/db/group-store";
import {
  buildFts5PhraseQuery,
  escapeLikePattern,
  MessageStore,
} from "@/lib/db/message-store";
import { LATEST_MIGRATION_VERSION, MigrationRunner } from "@/lib/db/migration-runner";
import { MIGRATION_029_SQL } from "@/lib/db/migrations/029-messages-fts";
import { sqlcipherPostKeyPragmas } from "@/lib/db/sqlcipher-open-pragmas";
import { splitStatements } from "@/lib/db/sql-utils";
import type { LocalMessage } from "@/lib/db/types";
import { SqliteCliDatabase } from "@/lib/test/sqlite-cli-database";
import { requireGeneratedPathOrSkipLocally } from "@/lib/test/ci-env-guard";

const ROOT = path.resolve(__dirname, "../..");
const hasSqlite = (() => {
  try {
    execFileSync("sqlite3", ["-version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

const openDbs: SqliteCliDatabase[] = [];
afterEach(async () => {
  for (const db of openDbs.splice(0)) await db.deleteDatabase();
});

async function freshDb(upTo?: number): Promise<SqliteCliDatabase> {
  const db = new SqliteCliDatabase();
  openDbs.push(db);
  await db.open();
  await new MigrationRunner().runMigrations(db, upTo === undefined ? {} : { upTo });
  return db;
}

function makeMessage(
  conversationId: string,
  plaintext: string,
  createdAt: number,
  overrides: Partial<LocalMessage> = {},
): LocalMessage {
  const id = overrides.id ?? `msg-${randomUUID()}`;
  return {
    id,
    clientId: overrides.clientId ?? `cli-${randomUUID()}`,
    conversationId,
    direction: overrides.direction ?? "incoming",
    kind: overrides.kind ?? "text",
    plaintext,
    ciphertext: overrides.ciphertext ?? new Uint8Array([1, 2, 3, 4]),
    messageType: overrides.messageType ?? 2,
    status: overrides.status ?? "delivered",
    senderDeviceId: overrides.senderDeviceId ?? "dev-1",
    senderUserId: overrides.senderUserId ?? "user-1",
    createdAt,
    ...overrides,
  };
}

describe("PERF-07 config & helpers", () => {
  it("app.json enables FTS5 alongside SQLCipher", () => {
    const appJson = JSON.parse(readFileSync(path.join(ROOT, "app.json"), "utf8"));
    const plugins: unknown[] = appJson.expo.plugins;
    const sqlitePlugin = plugins.find(
      (p) => Array.isArray(p) && p[0] === "expo-sqlite",
    ) as [string, { enableFTS?: boolean; useSQLCipher?: boolean }] | undefined;
    expect(sqlitePlugin).toBeDefined();
    expect(sqlitePlugin![1].enableFTS).toBe(true);
    expect(sqlitePlugin![1].useSQLCipher).toBe(true);

    const gradlePropsPath = path.join(ROOT, "android/gradle.properties");
    if (requireGeneratedPathOrSkipLocally(gradlePropsPath, "generated android/gradle.properties")) {
      expect(readFileSync(gradlePropsPath, "utf8")).toMatch(/^expo\.sqlite\.enableFTS=true$/m);
    }
    const podfilePropsPath = path.join(ROOT, "ios/Podfile.properties.json");
    if (requireGeneratedPathOrSkipLocally(podfilePropsPath, "generated ios/Podfile.properties.json")) {
      const podProps = JSON.parse(readFileSync(podfilePropsPath, "utf8"));
      expect(podProps["expo.sqlite.enableFTS"]).toBe("true");
    }
  });

  it("sqlcipherPostKeyPragmas keeps PRAGMA secure_delete = ON", () => {
    expect(sqlcipherPostKeyPragmas(5000)).toContain("PRAGMA secure_delete = ON");
  });

  it("splitStatements preserves CREATE TRIGGER BEGIN ... END bodies with inner semicolons", () => {
    const stmts = splitStatements(MIGRATION_029_SQL);
    expect(stmts).toHaveLength(5);
    expect(stmts[0]).toMatch(/^CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts/i);
    expect(stmts[1]).toMatch(/^CREATE TRIGGER IF NOT EXISTS messages_fts_ai[\s\S]*END$/i);
    expect(stmts[2]).toMatch(/^CREATE TRIGGER IF NOT EXISTS messages_fts_ad[\s\S]*END$/i);
    expect(stmts[3]).toMatch(/^CREATE TRIGGER IF NOT EXISTS messages_fts_au[\s\S]*END$/i);
    expect(stmts[4]).toBe("INSERT INTO messages_fts(messages_fts) VALUES ('rebuild')");
  });

  it("escapes FTS5 phrase quotes and LIKE wildcards", () => {
    expect(buildFts5PhraseQuery('say "hi" OR NOT')).toBe('"say ""hi"" OR NOT"');
    expect(escapeLikePattern("50%_\\")).toBe("%50\\%\\_\\\\%");
  });
});

describe.skipIf(!hasSqlite)("migration 029 + MessageStore.searchMessages (sqlite FTS5 trigram)", () => {
  it("applies cleanly on upgrade from v28, backfills pre-existing messages, is idempotent, and passes integrity-check", async () => {
    expect(LATEST_MIGRATION_VERSION).toBeGreaterThanOrEqual(29);
    const db = await freshDb(28);
    expect(
      await db.getFirst("SELECT name FROM sqlite_master WHERE name = 'messages_fts'"),
    ).toBeNull();

    const convStore = new ConversationStore(db);
    const msgStore = new MessageStore(db);
    const convId = `conv-${randomUUID()}`;
    await convStore.upsert({
      id: convId,
      peerUserId: `peer-${randomUUID()}`,
      peerUsername: "alice",
      peerDeviceId: "dev-a",
      lastMessagePreview: "",
      lastMessageAt: 1000,
      unreadCount: 0,
    });
    const pre = makeMessage(convId, "کتابخانه مرکزی تهران", 1000);
    await msgStore.insert(pre);

    // Upgrade to v29+
    await new MigrationRunner().runMigrations(db);

    for (const name of ["messages_fts", "messages_fts_ai", "messages_fts_ad", "messages_fts_au"]) {
      expect(
        await db.getFirst("SELECT name FROM sqlite_master WHERE name = ?", [name]),
        name,
      ).not.toBeNull();
    }

    // Pre-existing message is immediately searchable via backfill
    const hits = await msgStore.searchMessages({ query: "خانه" });
    expect(hits.map((m) => m.id)).toEqual([pre.id]);

    // Idempotent re-execution of migration 029 statements
    for (const stmt of splitStatements(MIGRATION_029_SQL)) {
      await db.run(stmt);
    }

    // FTS5 integrity-check passes without throwing
    await db.run("INSERT INTO messages_fts(messages_fts) VALUES ('integrity-check')");
  });

  it("keeps messages_fts synchronized on INSERT, UPDATE OF plaintext, status update, and DELETE", async () => {
    const db = await freshDb();
    const convStore = new ConversationStore(db);
    const msgStore = new MessageStore(db);
    const convId = `conv-${randomUUID()}`;
    await convStore.upsert({
      id: convId,
      peerUserId: `peer-${randomUUID()}`,
      peerUsername: "bob",
      peerDeviceId: "dev-b",
      lastMessagePreview: "",
      lastMessageAt: 1000,
      unreadCount: 0,
    });

    const m1 = makeMessage(convId, "Original secret phrase", 1000);
    const emptyMedia = makeMessage(convId, "", 1100, { kind: "image" });
    await msgStore.insert(m1);
    await msgStore.insert(emptyMedia);

    expect((await msgStore.searchMessages({ query: "secret" })).map((m) => m.id)).toEqual([m1.id]);

    // Status update does not break index
    await msgStore.updateStatus(m1.id, "sent");
    expect((await msgStore.searchMessages({ query: "secret" })).map((m) => m.id)).toEqual([m1.id]);

    // Plaintext update (e.g. message edit) immediately updates FTS5 index
    await db.run("UPDATE messages SET plaintext = ? WHERE id = ?", [
      "Edited replacement text",
      m1.id,
    ]);
    expect(await msgStore.searchMessages({ query: "secret" })).toEqual([]);
    expect((await msgStore.searchMessages({ query: "replacement" })).map((m) => m.id)).toEqual([
      m1.id,
    ]);

    // Deletion (e.g. disappearing message expiry) immediately removes from FTS5 index
    await msgStore.delete(m1.id);
    expect(await msgStore.searchMessages({ query: "replacement" })).toEqual([]);

    await msgStore.delete(emptyMedia.id);
    await db.run("INSERT INTO messages_fts(messages_fts) VALUES ('integrity-check')");
  });

  it("supports Persian mid-word substrings, English case-insensitive search, 1-2 char LIKE fallback, and special characters", async () => {
    const db = await freshDb();
    const convStore = new ConversationStore(db);
    const msgStore = new MessageStore(db);
    const convId = `conv-${randomUUID()}`;
    await convStore.upsert({
      id: convId,
      peerUserId: `peer-${randomUUID()}`,
      peerUsername: "sara",
      peerDeviceId: "dev-s",
      lastMessagePreview: "",
      lastMessageAt: 1000,
      unreadCount: 0,
    });

    const mPersian1 = makeMessage(convId, "رفتم کتابخانه دانشگاه", 1000);
    const mPersian2 = makeMessage(convId, "سلامتی شما آرزوی ماست", 2000);
    const mEnglish = makeMessage(convId, "Hello World Conference 2026", 3000);
    const mSpecial = makeMessage(
      convId,
      'Quote "OR" AND NOT -foo* 100%_done it\'s (ok) a:b \\slash',
      4000,
    );
    for (const m of [mPersian1, mPersian2, mEnglish, mSpecial]) {
      await msgStore.insert(m);
    }

    // Empty / whitespace query returns []
    expect(await msgStore.searchMessages({ query: "" })).toEqual([]);
    expect(await msgStore.searchMessages({ query: "   " })).toEqual([]);

    // Persian mid-word trigram substring matches
    expect((await msgStore.searchMessages({ query: "خانه" })).map((m) => m.id)).toEqual([
      mPersian1.id,
    ]);
    expect((await msgStore.searchMessages({ query: "سلام" })).map((m) => m.id)).toEqual([
      mPersian2.id,
    ]);
    expect((await msgStore.searchMessages({ query: "لامت" })).map((m) => m.id)).toEqual([
      mPersian2.id,
    ]);

    // English case-insensitive substring matches
    expect((await msgStore.searchMessages({ query: "world" })).map((m) => m.id)).toEqual([
      mEnglish.id,
    ]);
    expect((await msgStore.searchMessages({ query: "CONFER" })).map((m) => m.id)).toEqual([
      mEnglish.id,
    ]);

    // PERF-28 Option 3: 1-2 character queries use FTS5 unicode61 word-prefix index (no LIKE scan,
    // and punctuation-only separators never act as wildcards or crash FTS5 syntax).
    expect((await msgStore.searchMessages({ query: "سل" })).map((m) => m.id)).toEqual([
      mPersian2.id,
    ]);
    expect(await msgStore.searchMessages({ query: "%" })).toEqual([]);
    expect(await msgStore.searchMessages({ query: "_" })).toEqual([]);
    expect(await msgStore.searchMessages({ query: "%_" })).toEqual([]);
    expect(await msgStore.searchMessages({ query: "\\" })).toEqual([]);

    // 3+ character special characters & FTS5 operators never crash or inject
    for (const q of ['"OR"', "AND NOT", "-foo*", "100%_", "(ok)", "a:b", "it's"]) {
      const res = await msgStore.searchMessages({ query: q });
      expect(res.map((m) => m.id), `query: ${q}`).toEqual([mSpecial.id]);
    }
    expect(await msgStore.searchMessages({ query: '"""' })).toEqual([]);
  });

  it("supports 1:1 and group search parity, conversation scoping, newest-first order, pagination, and omits ciphertext", async () => {
    const db = await freshDb();
    const convStore = new ConversationStore(db);
    const groupStore = new GroupStore(db);
    const msgStore = new MessageStore(db);

    const dmId = `dm-${randomUUID()}`;
    const groupId = `grp-${randomUUID()}`;

    await convStore.upsert({
      id: dmId,
      peerUserId: `peer-${randomUUID()}`,
      peerUsername: "reza",
      peerDeviceId: "dev-r",
      lastMessagePreview: "",
      lastMessageAt: 1000,
      unreadCount: 0,
    });
    await groupStore.upsertGroup({
      id: groupId,
      encryptedMetadata: "Project Team",
      createdByUserId: "user-1",
      createdAt: 500,
      myRole: "owner",
      lastMessagePreview: "",
      lastMessageAt: 500,
      unreadCount: 0,
    });

    const dm1 = makeMessage(dmId, "deploy checklist alpha", 1000);
    const grp1 = makeMessage(groupId, "deploy checklist beta", 2000);
    const dm2 = makeMessage(dmId, "deploy checklist gamma", 3000);
    const grp2 = makeMessage(groupId, "deploy checklist delta", 4000);
    for (const m of [dm1, grp1, dm2, grp2]) {
      await msgStore.insert(m);
    }

    // Global search: newest-first across both 1:1 and group
    const all = await msgStore.searchMessages({ query: "checklist" });
    expect(all.map((m) => m.id)).toEqual([grp2.id, dm2.id, grp1.id, dm1.id]);
    // List columns exclude ciphertext BLOB
    expect(all[0]?.ciphertext).toBeUndefined();

    // Pagination (limit + offset)
    const page1 = await msgStore.searchMessages({ query: "checklist", limit: 2, offset: 0 });
    const page2 = await msgStore.searchMessages({ query: "checklist", limit: 2, offset: 2 });
    expect(page1.map((m) => m.id)).toEqual([grp2.id, dm2.id]);
    expect(page2.map((m) => m.id)).toEqual([grp1.id, dm1.id]);

    // In-chat 1:1 search
    const dmOnly = await msgStore.searchMessages({ query: "checklist", conversationId: dmId });
    expect(dmOnly.map((m) => m.id)).toEqual([dm2.id, dm1.id]);

    // In-chat group search
    const grpOnly = await msgStore.searchMessages({ query: "checklist", conversationId: groupId });
    expect(grpOnly.map((m) => m.id)).toEqual([grp2.id, grp1.id]);

    // 1-2 char scoped search parity
    const dmShort = await msgStore.searchMessages({ query: "ga", conversationId: dmId });
    expect(dmShort.map((m) => m.id)).toEqual([dm2.id]);
    const grpShort = await msgStore.searchMessages({ query: "de", conversationId: groupId });
    expect(grpShort.map((m) => m.id)).toEqual([grp2.id, grp1.id]);
  });

  it("PRAGMA secure_delete = ON is active on SQLite engine", async () => {
    const db = await freshDb();
    const row = await db.getFirst<{ secure_delete: number }>("PRAGMA secure_delete = ON; PRAGMA secure_delete;");
    expect(row?.secure_delete).toBe(1);
  });
});
