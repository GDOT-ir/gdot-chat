/**
 * ConversationStore.count(): a COUNT query on the real schema (all migrations, real SQL over the
 * sqlite3 CLI) that agrees with listAll().length and with the in-memory store. Fresh database and
 * ids per test.
 */
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";

import { afterEach, describe, expect, it } from "vitest";

import { ConversationStore } from "@/lib/db/conversation-store";
import { MigrationRunner } from "@/lib/db/migration-runner";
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

function conversation(): Conversation {
  return {
    id: randomUUID(),
    peerUserId: randomUUID(),
    peerUsername: `peer_${Math.random().toString(36).slice(2, 8)}`,
    peerDeviceId: randomUUID(),
    lastMessagePreview: "",
    lastMessageAt: 0,
    unreadCount: 0,
  };
}

describe.skipIf(!hasSqlite)("ConversationStore.count (real schema)", () => {
  it("is 0 on an empty database and follows inserts; an upsert of an existing row does not count twice", async () => {
    const db = new SqliteCliDatabase();
    open.push(db);
    await db.open();
    await new MigrationRunner().runMigrations(db);
    const store = new ConversationStore(db);
    expect(await store.count()).toBe(0);

    const rows = [conversation(), conversation(), conversation()];
    for (const row of rows) await store.upsert(row);
    expect(await store.count()).toBe(3);
    expect(await store.count()).toBe((await store.listAll()).length);

    await store.upsert({ ...rows[0]!, lastMessagePreview: "changed" });
    expect(await store.count()).toBe(3);
  });
});

describe("MemoryConversationStore.count", () => {
  it("matches listAll().length", async () => {
    const store = new MemoryConversationStore();
    expect(await store.count()).toBe(0);
    await store.upsert(conversation());
    const second = conversation();
    await store.upsert(second);
    await store.upsert({ ...second, lastMessagePreview: "x" });
    expect(await store.count()).toBe(2);
    expect(await store.count()).toBe((await store.listAll()).length);
  });
});
