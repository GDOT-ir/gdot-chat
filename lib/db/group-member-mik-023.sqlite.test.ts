/**
 * Round 2b: migration 023 (per-group identity-key mismatch / acceptance) on a real SQLite engine,
 * with the in-memory store held to the same behaviour. Fresh database and ids per test.
 */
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

async function sqliteStore(upTo?: number) {
  const db = new SqliteCliDatabase();
  open.push(db);
  await db.open();
  await new MigrationRunner().runMigrations(db, upTo === undefined ? {} : { upTo });
  return { db, store: new GroupStore(db) };
}

async function exercise(store: IGroupStore) {
  const g = randomUUID();
  const u = randomUUID();
  await store.upsertGroup({ id: g, encryptedMetadata: null, createdByUserId: u, createdAt: 1, myRole: "member", lastMessagePreview: "", lastMessageAt: 0, unreadCount: 0 });
  await store.upsertMember({ groupId: g, userId: u, username: "u", role: "member", joinedAt: 1, leftAt: null });
  const row = async () => (await store.listMembers(g, true)).find((m) => m.userId === u)!;
  expect((await row()).mikMismatch ?? false).toBe(false);

  await store.setMemberMik!(g, u, { mismatch: true });
  expect((await row()).mikMismatch).toBe(true);
  const accepted = crypto.getRandomValues(new Uint8Array(32));
  await store.setMemberMik!(g, u, { mismatch: false, acceptedMik: accepted });
  await store.setMemberMik!(g, u, { mismatch: true }); // undefined acceptedMik keeps the stored one
  const r = await row();
  expect(r.mikMismatch).toBe(true);
  expect(Array.from(r.acceptedMik!)).toEqual(Array.from(accepted));
  // A later member upsert (server refresh) keeps the flags.
  await store.upsertMember({ groupId: g, userId: u, username: "u2", role: "member", joinedAt: 1, leftAt: null });
  expect((await row()).mikMismatch).toBe(true);

  await store.deleteGroup!(g);
  await store.upsertGroup({ id: g, encryptedMetadata: null, createdByUserId: u, createdAt: 1, myRole: "member", lastMessagePreview: "", lastMessageAt: 0, unreadCount: 0 });
  await store.upsertMember({ groupId: g, userId: u, username: "u", role: "member", joinedAt: 1, leftAt: null });
  const fresh = await row();
  expect(fresh.mikMismatch ?? false).toBe(false);
  expect(fresh.acceptedMik ?? null).toBeNull();
}

describe("group member identity-key state (memory store)", () => {
  it("records mismatch and acceptance, keeps them across refresh and clears them with the group", async () => {
    await exercise(new MemoryGroupStore());
  });
});

describe.skipIf(!hasSqlite)("migration 023 + GroupStore (sqlite)", () => {
  it("records mismatch and acceptance, keeps them across refresh and clears them with the group", async () => {
    await exercise((await sqliteStore()).store);
  });

  it("upgrades an install at 022 without touching existing members", async () => {
    const { db, store } = await sqliteStore(22);
    const g = randomUUID();
    const u = randomUUID();
    await db.run("INSERT INTO local_groups (id, created_by_user_id, created_at, my_role) VALUES (?, ?, 1, 'member')", [g, u]);
    await db.run("INSERT INTO local_group_members (group_id, user_id, username, role, joined_at) VALUES (?, ?, 'x', 'member', 5)", [g, u]);
    await new MigrationRunner().runMigrations(db, {});
    const [m] = await store.listMembers(g, true);
    expect(m?.userId).toBe(u);
    expect(m?.mikMismatch ?? false).toBe(false);
  });
});
