/**
 * PERF-41: batched own-sync takeParked (no N+1 loop), NOT EXISTS prune,
 * and paginated ConversationStore.list() on real SQLite schema.
 */
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";

import { afterEach, describe, expect, it } from "vitest";

import {
  ConversationStore,
  GROUP_ANCHOR_PREFIX,
} from "@/lib/db/conversation-store";
import type { IDatabase, RunResult, SqlParams } from "@/lib/db/database-types";
import { MessageStore } from "@/lib/db/message-store";
import { MigrationRunner } from "@/lib/db/migration-runner";
import { SqlOwnSyncStore } from "@/lib/db/own-sync-store";
import type { Conversation } from "@/lib/db/types";
import { MemoryConversationStore } from "@/lib/test/memory-stores";
import { SqliteCliDatabase } from "@/lib/test/sqlite-cli-database";

const hasSqlite = (() => {
  try {
    execFileSync("sqlite3", ["-version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

const open: SqliteCliDatabase[] = [];
afterEach(async () => {
  for (const db of open.splice(0)) await db.deleteDatabase();
});

function wrapCountingDb(inner: IDatabase) {
  const queries: string[] = [];
  const wrapped: IDatabase = {
    open: (p) => inner.open(p),
    close: () => inner.close(),
    isOpen: () => inner.isOpen(),
    deleteDatabase: () => inner.deleteDatabase(),
    run: (sql: string, params?: SqlParams): Promise<RunResult> => {
      queries.push(sql);
      return inner.run(sql, params);
    },
    getFirst: <T>(sql: string, params?: SqlParams): Promise<T | null> => {
      queries.push(sql);
      return inner.getFirst<T>(sql, params);
    },
    getAll: <T>(sql: string, params?: SqlParams): Promise<T[]> => {
      queries.push(sql);
      return inner.getAll<T>(sql, params);
    },
    withTransaction: <T>(fn: () => Promise<T>): Promise<T> =>
      inner.withTransaction(fn),
  };
  return { wrapped, queries };
}

function makeConv(lastMessageAt: number, peerUserId = randomUUID()): Conversation {
  return {
    id: randomUUID(),
    peerUserId,
    peerUsername: `peer_${Math.random().toString(36).slice(2, 8)}`,
    peerDeviceId: randomUUID(),
    lastMessagePreview: `msg_${lastMessageAt}`,
    lastMessageAt,
    unreadCount: 0,
  };
}

describe.skipIf(!hasSqlite)("PERF-41 real SQLite", () => {
  it("takeParked executes a single batched SELECT and single batched DELETE for multiple keys", async () => {
    const db = new SqliteCliDatabase();
    open.push(db);
    await db.open();
    await new MigrationRunner().runMigrations(db);
    const { wrapped, queries } = wrapCountingDb(db);
    const store = new SqlOwnSyncStore(wrapped);

    const now = 1_000_000;
    const keys: string[] = [];
    for (let i = 0; i < 12; i++) {
      const k = `park-${i}-${randomUUID()}`;
      keys.push(k);
      await store.park({
        key: k,
        kind: i % 2 === 0 ? "read" : "receipt",
        data: { idx: i },
        expiresAt: i < 3 ? now - 10 : now + 60_000,
      });
    }

    queries.length = 0;
    const taken = await store.takeParked(
      [...keys, keys[0]!, `missing-${randomUUID()}`],
      now,
    );
    const selectCount = queries.filter((q) => q.startsWith("SELECT")).length;
    const deleteCount = queries.filter((q) => q.startsWith("DELETE")).length;
    expect(selectCount).toBe(1);
    expect(deleteCount).toBe(1);
    expect(taken).toHaveLength(9);
    expect(taken.every((r) => r.expiresAt > now)).toBe(true);

    // Calling again finds nothing (both expired and live rows were deleted).
    expect(await store.takeParked(keys, now)).toEqual([]);
  });

  it("takeParked chunks cleanly beyond 500 keys and handles empty input", async () => {
    const db = new SqliteCliDatabase();
    open.push(db);
    await db.open();
    await new MigrationRunner().runMigrations(db);
    const { wrapped, queries } = wrapCountingDb(db);
    const store = new SqlOwnSyncStore(wrapped);

    expect(await store.takeParked([], Date.now())).toEqual([]);
    expect(queries).toHaveLength(0);

    const manyKeys = Array.from({ length: 505 }, (_, i) => `k-${i}`);
    const result = await store.takeParked(manyKeys, Date.now());
    expect(result).toEqual([]);
    const selects = queries.filter((q) => q.startsWith("SELECT"));
    expect(selects).toHaveLength(2);
  });

  it("prune uses NOT EXISTS (not NOT IN) and removes orphan reads while keeping live rows", async () => {
    const db = new SqliteCliDatabase();
    open.push(db);
    await db.open();
    await new MigrationRunner().runMigrations(db);
    const { wrapped, queries } = wrapCountingDb(db);
    const store = new SqlOwnSyncStore(wrapped);
    const convStore = new ConversationStore(db);

    const conv = makeConv(500);
    await convStore.upsert(conv);
    const liveMsgId = randomUUID();
    const orphanMsgId = randomUUID();
    const messageStore = new MessageStore(db);
    await messageStore.insert({
      id: liveMsgId,
      conversationId: conv.id,
      clientId: randomUUID(),
      direction: "incoming",
      kind: "text",
      plaintext: "hi",
      senderDeviceId: conv.peerDeviceId,
      status: "delivered",
      createdAt: 500,
    });

    const now = 2_000_000;
    await store.markRead([
      { messageId: liveMsgId, conversationId: conv.id, readAtMs: now },
      { messageId: orphanMsgId, conversationId: conv.id, readAtMs: now },
    ]);
    await store.park({ key: "exp", kind: "read", data: {}, expiresAt: now - 1 });
    await store.park({ key: "live", kind: "read", data: {}, expiresAt: now + 10_000 });

    queries.length = 0;
    await store.prune(now);

    const pruneReadSql = queries.find((q) => q.includes("DELETE FROM message_reads"));
    expect(pruneReadSql).toBeTruthy();
    expect(pruneReadSql).toContain("NOT EXISTS");
    expect(pruneReadSql).not.toContain("NOT IN");

    expect(await store.isRead(liveMsgId)).toBe(true);
    expect(await store.isRead(orphanMsgId)).toBe(false);
    expect(await store.takeParked(["exp", "live"], now)).toHaveLength(1);
  });

  it("ConversationStore.list paginates deterministically and excludes group anchors when requested", async () => {
    const db = new SqliteCliDatabase();
    open.push(db);
    await db.open();
    await new MigrationRunner().runMigrations(db);
    const store = new ConversationStore(db);

    const c1 = makeConv(100);
    const c2 = makeConv(200);
    const c3 = makeConv(300);
    const anchor = makeConv(250, `${GROUP_ANCHOR_PREFIX}${randomUUID()}`);
    const c4 = makeConv(400);
    for (const c of [c1, c2, c3, anchor, c4]) await store.upsert(c);

    const page1 = await store.list({ limit: 2, offset: 0, excludeGroupAnchors: true });
    const page2 = await store.list({ limit: 2, offset: 2, excludeGroupAnchors: true });
    const page3 = await store.list({ limit: 2, offset: 4, excludeGroupAnchors: true });
    expect(page1.map((c) => c.id)).toEqual([c4.id, c3.id]);
    expect(page2.map((c) => c.id)).toEqual([c2.id, c1.id]);
    expect(page3).toEqual([]);

    const allWithAnchor = await store.list({ limit: 10, offset: 0 });
    expect(allWithAnchor).toHaveLength(5);
  });
});

describe("MemoryConversationStore.list (PERF-41 parity)", () => {
  it("paginates and filters group anchors identically to SQLite", async () => {
    const store = new MemoryConversationStore();
    const c1 = makeConv(10);
    const c2 = makeConv(20);
    const anchor = makeConv(25, `${GROUP_ANCHOR_PREFIX}${randomUUID()}`);
    const c3 = makeConv(30);
    for (const c of [c1, c2, anchor, c3]) await store.upsert(c);

    const p1 = await store.list({ limit: 2, offset: 0, excludeGroupAnchors: true });
    const p2 = await store.list({ limit: 2, offset: 2, excludeGroupAnchors: true });
    expect(p1.map((c) => c.id)).toEqual([c3.id, c2.id]);
    expect(p2.map((c) => c.id)).toEqual([c1.id]);
  });
});

