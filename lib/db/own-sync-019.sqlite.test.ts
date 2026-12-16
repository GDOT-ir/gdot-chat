/**
 * Phase 3 round 1 — migration 019 and the SQL own-sync store on a real SQLite engine.
 * Upgrading treats every existing incoming message as read (badges start clean); afterwards the
 * badge is the number of incoming messages without a read mark. Fresh database and ids per test.
 */
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";

import { afterEach, describe, expect, it } from "vitest";

import { LATEST_MIGRATION_VERSION, MigrationRunner } from "@/lib/db/migration-runner";
import { MessageStore } from "@/lib/db/message-store";
import { SqlOwnSyncStore } from "@/lib/db/own-sync-store";
import type { LocalMessage } from "@/lib/db/types";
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

async function freshDb(upTo?: number) {
  const db = new SqliteCliDatabase();
  open.push(db);
  await db.open();
  await new MigrationRunner().runMigrations(db, upTo === undefined ? {} : { upTo });
  return db;
}

async function seedConversation(db: SqliteCliDatabase, unread = 0) {
  const id = randomUUID();
  await db.run(
    "INSERT INTO conversations (id, peer_user_id, peer_username, peer_device_id, last_message_preview, last_message_at, unread_count) VALUES (?, ?, ?, ?, '', 0, ?)",
    [id, randomUUID(), "peer", randomUUID(), unread],
  );
  return id;
}

async function addMessage(db: SqliteCliDatabase, conversationId: string, direction: "incoming" | "outgoing", kind: LocalMessage["kind"] = "text") {
  const m: LocalMessage = {
    id: randomUUID(),
    clientId: randomUUID(),
    conversationId,
    direction,
    kind,
    plaintext: "t",
    status: direction === "incoming" ? "delivered" : "sent",
    senderDeviceId: randomUUID(),
    createdAt: Date.now(),
  };
  await new MessageStore(db).insert(m);
  return m;
}

describe.skipIf(!hasSqlite)("migration 019 + SqlOwnSyncStore (sqlite)", () => {
  it("is the latest migration and marks existing incoming messages read, resetting badges", async () => {
    expect(LATEST_MIGRATION_VERSION).toBeGreaterThanOrEqual(19);
    const db = await freshDb(18);
    const conv = await seedConversation(db, 7);
    const inc = await addMessage(db, conv, "incoming");
    await addMessage(db, conv, "outgoing");
    await new MigrationRunner().runMigrations(db, {});
    const store = new SqlOwnSyncStore(db);
    expect(await store.isRead(inc.id)).toBe(true);
    expect(await store.countUnread(conv)).toBe(0);
    const row = await db.getFirst<{ unread_count: number }>("SELECT unread_count FROM conversations WHERE id = ?", [conv]);
    expect(row?.unread_count).toBe(0);
  });

  it("counts unread incoming messages and marks them read once", async () => {
    const db = await freshDb();
    const store = new SqlOwnSyncStore(db);
    expect(store.exactUnread).toBe(true);
    const conv = await seedConversation(db);
    const a = await addMessage(db, conv, "incoming");
    const b = await addMessage(db, conv, "incoming");
    await addMessage(db, conv, "outgoing");
    await addMessage(db, conv, "incoming", "system");
    expect(await store.countUnread(conv)).toBe(2);
    const fresh = await store.markRead([{ messageId: a.id, conversationId: conv, readAtMs: 1000 }]);
    expect(fresh).toEqual([a.id]);
    expect(await store.markRead([{ messageId: a.id, conversationId: conv, readAtMs: 2000 }])).toEqual([]);
    expect(await store.countUnread(conv)).toBe(1);
    await store.markRead([{ messageId: b.id, conversationId: conv, readAtMs: 3000 }]);
    expect(await store.countUnread(conv)).toBe(0);
  });

  it("queues read notices durably and parks early notices until taken or expired", async () => {
    const db = await freshDb();
    const store = new SqlOwnSyncStore(db);
    const id = randomUUID();
    const items = [{ c: randomUUID(), m: randomUUID(), a: 5 }];
    await store.enqueueReadSync({ id, items, createdAt: 10, nextAttemptAt: 50, attempts: 0 });
    expect(await store.listReadSyncDue(40, 10)).toEqual([]);
    const due = await store.listReadSyncDue(60, 10);
    expect(due.map((r) => r.items)).toEqual([items]);
    await store.rescheduleReadSync(id, 500, 1);
    expect(await store.nextReadSyncAttempt()).toBe(500);
    await store.deleteReadSync([id]);
    expect(await store.nextReadSyncAttempt()).toBeNull();

    const k1 = "read:" + randomUUID();
    const k2 = "rcpt:" + randomUUID();
    await store.park({ key: k1, kind: "read", data: { c: "x", a: 1 }, expiresAt: 100 });
    await store.park({ key: k2, kind: "receipt", data: {}, expiresAt: 100 });
    expect((await store.takeParked([k1], 50)).map((r) => r.data)).toEqual([{ c: "x", a: 1 }]);
    expect(await store.takeParked([k1], 50)).toEqual([]);
    await store.prune(200);
    expect(await store.takeParked([k2], 50)).toEqual([]);
  });

  it("prune removes read marks of deleted messages", async () => {
    const db = await freshDb();
    const store = new SqlOwnSyncStore(db);
    const conv = await seedConversation(db);
    const m = await addMessage(db, conv, "incoming");
    await store.markRead([{ messageId: m.id, conversationId: conv, readAtMs: 1 }]);
    await db.run("DELETE FROM messages WHERE id = ?", [m.id]);
    await store.prune(0);
    expect(await store.isRead(m.id)).toBe(false);
  });
});
