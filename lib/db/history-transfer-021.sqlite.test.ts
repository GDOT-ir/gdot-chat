/**
 * Phase 3 round 1b — migration 021 and the SQL history-transfer store on a real SQLite engine, plus
 * the rollback helpers it relies on (empty-chat delete, group delete). Fresh database and ids per test.
 */
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";

import { afterEach, describe, expect, it } from "vitest";

import { ConversationStore } from "@/lib/db/conversation-store";
import { GroupStore } from "@/lib/db/group-store";
import { SqlHistoryTransferStore, type HistoryTransferRow } from "@/lib/db/history-transfer-store";
import { LATEST_MIGRATION_VERSION, MigrationRunner } from "@/lib/db/migration-runner";
import { MessageStore } from "@/lib/db/message-store";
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

function row(o: Partial<HistoryTransferRow> = {}): HistoryTransferRow {
  return {
    transferId: randomUUID(),
    role: "source",
    peerDeviceId: randomUUID(),
    state: "sending",
    mediaMode: "recent",
    rootKey: new Uint8Array(32).map((_, i) => i + 1),
    transcript: new Uint8Array([9, 8, 7]),
    listVersion: 4,
    nextSeg: 3,
    cursor: { conv: "1:" + randomUUID(), at: 123, id: randomUUID() },
    acked: [{ seg: 0, digest: "AAAA" }],
    pending: [{ seg: 1, digest: "BBBB", blobId: randomUUID(), cursor: null }],
    stats: { messages: 10, bytes: 2048, segments: 1 },
    error: null,
    createdAt: 1,
    updatedAt: 2,
    ...o,
  };
}

describe.skipIf(!hasSqlite)("migration 021 + SqlHistoryTransferStore (sqlite)", () => {
  it("upgrades from 020 and is the latest migration", async () => {
    const db = await freshDb(20);
    await new MigrationRunner().runMigrations(db, {});
    expect(LATEST_MIGRATION_VERSION).toBeGreaterThanOrEqual(21);
    const t = await db.getAll<{ name: string }>("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'history_%' ORDER BY name");
    expect(t.map((x) => x.name)).toEqual(["history_import_items", "history_transfers"]);
  });

  it("saves, updates, lists and deletes transfers (key bytes, cursor and segment lists intact)", async () => {
    const store = new SqlHistoryTransferStore(await freshDb());
    const r = row();
    await store.save(r);
    expect(await store.get(r.transferId)).toEqual(r);
    const next = { ...r, state: "paused" as const, nextSeg: 5, acked: [...r.acked, { seg: 1, digest: "BBBB" }], pending: [], error: "offline", updatedAt: 9 };
    await store.save(next);
    expect(await store.get(r.transferId)).toEqual(next);
    const other = row({ createdAt: 5, role: "target", rootKey: null, transcript: null, cursor: null });
    await store.save(other);
    expect((await store.list()).map((x) => x.transferId)).toEqual([r.transferId, other.transferId]);
    await store.addItems(r.transferId, [{ kind: "msg", id: "m1", extra: "{}" }, { kind: "conv", id: "c1" }, { kind: "msg", id: "m1", extra: "{}" }]);
    const items = await store.listItems(r.transferId);
    expect(items).toHaveLength(2);
    expect(items).toEqual(expect.arrayContaining([{ kind: "msg", id: "m1", extra: "{}" }, { kind: "conv", id: "c1" }]));
    await store.delete(r.transferId);
    expect(await store.get(r.transferId)).toBeNull();
    expect(await store.listItems(r.transferId)).toEqual([]);
    expect(await store.get(other.transferId)).not.toBeNull();
  });

  it("rollback helpers: an empty chat row is deleted, one with messages is kept; a group goes with its members", async () => {
    const db = await freshDb();
    const convs = new ConversationStore(db);
    const groups = new GroupStore(db);
    const empty = randomUUID();
    const full = randomUUID();
    for (const id of [empty, full]) {
      await convs.upsert({ id, peerUserId: randomUUID(), peerUsername: "p", peerDeviceId: randomUUID(), lastMessagePreview: "", lastMessageAt: 0, unreadCount: 0 });
    }
    await new MessageStore(db).insert({ id: randomUUID(), clientId: randomUUID(), conversationId: full, direction: "incoming", kind: "text", plaintext: "x", status: "delivered", senderDeviceId: randomUUID(), createdAt: 1 });
    await convs.deleteIfEmpty(empty);
    await convs.deleteIfEmpty(full);
    expect(await convs.getById(empty)).toBeNull();
    expect(await convs.getById(full)).not.toBeNull();
    const gid = randomUUID();
    await groups.upsertGroup({ id: gid, encryptedMetadata: null, createdByUserId: "u", createdAt: 1, myRole: "member", lastMessagePreview: "", lastMessageAt: 0, unreadCount: 0 });
    await groups.upsertMember({ groupId: gid, userId: "u", username: "u", role: "admin", joinedAt: 1, leftAt: null });
    await groups.deleteGroup(gid);
    expect(await groups.getGroup(gid)).toBeNull();
    expect(await groups.listMembers(gid, false)).toEqual([]);
  });
});
