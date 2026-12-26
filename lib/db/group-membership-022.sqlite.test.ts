import { signTestBytes } from "@/lib/test/sign-test-helper";
/**
 * Phase 3 round 2: migration 022 (signed group membership side tables) and GroupStore on a real
 * SQLite engine. Fresh database and ids per test.
 */
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";

import { afterEach, describe, expect, it } from "vitest";

import { GroupStore, type LocalGroup } from "@/lib/db/group-store";
import { LATEST_MIGRATION_VERSION, MigrationRunner } from "@/lib/db/migration-runner";
import { MIGRATION_022_SQL } from "@/lib/db/migrations/022-group-membership";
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

function group(id: string, o: Partial<LocalGroup> = {}): LocalGroup {
  return {
    id,
    encryptedMetadata: null,
    createdByUserId: randomUUID(),
    createdAt: 1,
    myRole: "member",
    lastMessagePreview: "",
    lastMessageAt: 0,
    unreadCount: 0,
    ...o,
  };
}

describe.skipIf(!hasSqlite)("migration 022 + GroupStore membership (sqlite)", () => {
  it("upgrades an install at 021: existing groups and members keep working and read as legacy", async () => {
    const db = await freshDb(21);
    const g = randomUUID();
    const [a, b] = [randomUUID(), randomUUID()];
    await db.run("INSERT INTO local_groups (id, created_by_user_id, created_at, my_role) VALUES (?, ?, 1, 'admin')", [g, a]);
    for (const u of [a, b]) {
      await db.run("INSERT INTO local_group_members (group_id, user_id, username, role, joined_at) VALUES (?, ?, 'x', 'member', 5)", [g, u]);
    }
    await new MigrationRunner().runMigrations(db, {});
    expect(LATEST_MIGRATION_VERSION).toBeGreaterThanOrEqual(22);
    const tables = await db.getAll<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'group_member%' ORDER BY name",
    );
    // 023 adds group_member_mik (identity-key check) next to the 022 tables.
    expect(tables.map((t) => t.name)).toEqual(["group_member_auth", "group_member_mik", "group_membership_ops", "group_membership_state"]);
    const store = new GroupStore(db);
    const members = await store.listMembers(g, true);
    expect(members.map((m) => m.userId).sort()).toEqual([a, b].sort());
    expect(members.every((m) => m.authState === "legacy" && m.reviewState === "legacy")).toBe(true);
    expect(await store.getGroup(g)).toMatchObject({ membershipEpoch: 0, membershipConfirmed: false });
  });

  it("is safe to run twice, also on a dev database that already has extra member columns", async () => {
    const db = await freshDb(21);
    await db.run("ALTER TABLE local_group_members ADD COLUMN auth_state TEXT NOT NULL DEFAULT 'legacy'");
    await db.run("ALTER TABLE local_group_members ADD COLUMN review_state TEXT NOT NULL DEFAULT 'legacy'");
    await new MigrationRunner().runMigrations(db, {});
    // Re-run 022 statement by statement: CREATE … IF NOT EXISTS only, so nothing fails.
    for (const stmt of MIGRATION_022_SQL.split(";").map((s) => s.trim()).filter(Boolean)) await db.run(stmt);
    const store = new GroupStore(db);
    const g = randomUUID();
    const u = randomUUID();
    await store.upsertGroup(group(g));
    await store.upsertMember({ groupId: g, userId: u, username: "u", role: "member", joinedAt: 1, leftAt: null, authState: "quarantine" });
    const [row] = await store.listMembers(g, false);
    expect(row?.authState).toBe("quarantine");
  });

  it("stores auth state, epochs and the pinned key; quarantined rows are never active", async () => {
    const store = new GroupStore(await freshDb());
    const g = randomUUID();
    const [ok, ghost] = [randomUUID(), randomUUID()];
    const pin = Uint8Array.from({ length: 32 }, (_, i) => i);
    await store.upsertGroup(group(g, { membershipEpoch: 3, membershipConfirmed: true }));
    await store.upsertMember({ groupId: g, userId: ok, username: "ok", role: "member", joinedAt: 1, leftAt: null, authState: "member", reviewState: "pending", joinedEpoch: 2, leftEpoch: null, pinnedMik: pin });
    await store.upsertMember({ groupId: g, userId: ghost, username: "ghost", role: "member", joinedAt: 1, leftAt: null, authState: "quarantine" });
    expect((await store.listMembers(g, true)).map((m) => m.userId)).toEqual([ok]);
    expect(await store.listActiveGroupIdsForMember(ghost)).toEqual([]);
    expect(await store.listActiveGroupIdsForMember(ok)).toEqual([g]);
    const okRow = (await store.listMembers(g, false)).find((m) => m.userId === ok)!;
    expect(okRow).toMatchObject({ authState: "member", reviewState: "pending", joinedEpoch: 2, leftEpoch: null });
    expect(Array.from(okRow.pinnedMik!)).toEqual(Array.from(pin));
    // A plain upsert (no auth fields) keeps the stored auth state.
    await store.upsertMember({ groupId: g, userId: ghost, username: "ghost2", role: "member", joinedAt: 1, leftAt: null });
    expect((await store.listMembers(g, false)).find((m) => m.userId === ghost)?.authState).toBe("quarantine");
    // Group upsert without membership fields keeps the epoch.
    await store.upsertGroup(group(g));
    expect(await store.getGroup(g)).toMatchObject({ membershipEpoch: 3, membershipConfirmed: true });
  });

  it("appends and lists verified statements in order; deleteGroup removes them", async () => {
    const store = new GroupStore(await freshDb());
    const g = randomUUID();
    await store.upsertGroup(group(g));
    const op = (epoch: number) => ({ epoch, body: new Uint8Array([epoch, 1, 2]), signature: signTestBytes("gm-022-op", new Uint8Array([epoch, 1, 2])), signerUserId: randomUUID(), signerDeviceId: randomUUID() });
    await store.appendMembershipOps(g, [op(1), op(2)]);
    await store.appendMembershipOps(g, [op(3)]);
    const ops = await store.listMembershipOps(g);
    expect(ops.map((o) => o.epoch)).toEqual([1, 2, 3]);
    expect(Array.from(ops[1]!.body)).toEqual([2, 1, 2]);
    expect(ops[2]!.signature.length).toBe(64);
    await store.deleteGroup(g);
    expect(await store.listMembershipOps(g)).toEqual([]);
  });
});
