import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";

import { afterEach, describe, expect, it } from "vitest";

import { GroupStore, MemoryGroupStore, type IGroupStore } from "@/lib/db/group-store";
import { MigrationRunner } from "@/lib/db/migration-runner";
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

async function makeSqliteStore(): Promise<IGroupStore> {
  const db = new SqliteCliDatabase();
  open.push(db);
  await new MigrationRunner().runMigrations(db, {});
  return new GroupStore(db);
}

function suite(name: string, make: () => Promise<IGroupStore>, skip = false) {
  describe.skipIf(skip)(`GroupStore federation domains (${name})`, () => {
    it("persists homeServerDomain and member serverDomain and preserves them when omitted", async () => {
      const store = await make();
      const groupId = randomUUID();
      const creatorId = randomUUID();
      const remoteId = randomUUID();
      const localId = randomUUID();
      const now = Date.now();

      await store.upsertGroup({
        id: groupId,
        encryptedMetadata: null,
        createdByUserId: creatorId,
        createdAt: now,
        myRole: "admin",
        lastMessagePreview: "",
        lastMessageAt: now,
        unreadCount: 0,
        homeServerDomain: "home.remote.example",
      });
      await store.upsertMember({
        groupId,
        userId: remoteId,
        username: "bob",
        role: "member",
        joinedAt: now,
        leftAt: null,
        serverDomain: "peer.remote.example",
      });
      await store.upsertMember({
        groupId,
        userId: localId,
        username: "alice",
        role: "admin",
        joinedAt: now,
        leftAt: null,
      });

      // Updating without domain fields preserves stored values.
      await store.upsertGroup({
        id: groupId,
        encryptedMetadata: "updated",
        createdByUserId: creatorId,
        createdAt: now,
        myRole: "admin",
        lastMessagePreview: "hi",
        lastMessageAt: now + 1,
        unreadCount: 1,
      });
      await store.upsertMember({
        groupId,
        userId: remoteId,
        username: "bobby",
        role: "member",
        joinedAt: now,
        leftAt: null,
      });

      const group = await store.getGroup(groupId);
      expect(group?.homeServerDomain).toBe("home.remote.example");
      const members = await store.listMembers(groupId, false);
      expect(members.find((m) => m.userId === remoteId)?.serverDomain).toBe("peer.remote.example");
      expect(members.find((m) => m.userId === localId)?.serverDomain ?? null).toBeNull();

      // Explicit null clears stored values.
      await store.upsertGroup({
        id: groupId,
        encryptedMetadata: "updated",
        createdByUserId: creatorId,
        createdAt: now,
        myRole: "admin",
        lastMessagePreview: "hi",
        lastMessageAt: now + 2,
        unreadCount: 0,
        homeServerDomain: null,
      });
      await store.upsertMember({
        groupId,
        userId: remoteId,
        username: "bobby",
        role: "member",
        joinedAt: now,
        leftAt: null,
        serverDomain: null,
      });
      expect((await store.getGroup(groupId))?.homeServerDomain ?? null).toBeNull();
      expect((await store.listMembers(groupId, false)).find((m) => m.userId === remoteId)?.serverDomain ?? null).toBeNull();
    });
  });
}

suite("memory", async () => new MemoryGroupStore());
suite("sqlite", makeSqliteStore, !hasSqlite);
