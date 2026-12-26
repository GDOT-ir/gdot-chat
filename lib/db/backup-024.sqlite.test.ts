import { signTestBytes } from "@/lib/test/sign-test-helper";
/**
 * Phase 3 round 3: migration 024 (backup state + restore journal) and the SQL stores a restore
 * rollback uses, on a real SQLite engine. Fresh database and ids per test.
 */
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";

import { afterEach, describe, expect, it } from "vitest";

import { BackupStore } from "@/lib/db/backup-store";
import { GroupStore } from "@/lib/db/group-store";
import { LATEST_MIGRATION_VERSION, MigrationRunner } from "@/lib/db/migration-runner";
import { MIGRATION_024_SQL } from "@/lib/db/migrations/024-backup";
import { IdentityAlertStore, SqlIdentityAlertPersistence } from "@/lib/identity/identity-alerts";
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

describe.skipIf(!hasSqlite)("migration 024 + backup store (sqlite)", () => {
  it("is the latest migration, creates its tables and can be re-run", async () => {
    expect(LATEST_MIGRATION_VERSION).toBeGreaterThanOrEqual(24);
    const db = await freshDb(23);
    expect(await db.getFirst("SELECT name FROM sqlite_master WHERE name = 'backup_state'")).toBeNull();
    await new MigrationRunner().runMigrations(db, {});
    for (const t of ["backup_state", "backup_restore_items"]) {
      expect(await db.getFirst("SELECT name FROM sqlite_master WHERE name = ?", [t])).not.toBeNull();
    }
    for (const stmt of MIGRATION_024_SQL.split(";").map((x) => x.trim()).filter(Boolean)) await db.run(stmt);
  });

  it("records backups, counts and resets wrong passphrases", async () => {
    const s = new BackupStore(await freshDb());
    expect((await s.getState()).failedAttempts).toBe(0);
    await s.recordBackup(1000, 4242);
    expect(await s.recordFailure(2000)).toBe(1);
    expect(await s.recordFailure(3000)).toBe(2);
    let st = await s.getState();
    expect(st).toMatchObject({ lastBackupAt: 1000, lastBackupBytes: 4242, failedAttempts: 2, lastFailedAt: 3000 });
    await s.resetFailures();
    st = await s.getState();
    expect(st.failedAttempts).toBe(0);
    expect(st.lastFailedAt).toBeNull();
  });

  it("keeps the restore journal in order, survives a reopen of the store, and forgets it at the end", async () => {
    const db = await freshDb();
    const s = new BackupStore(db);
    const rid = randomUUID();
    await s.beginRestore(rid, 5);
    await s.addItems(rid, [{ kind: "trust", id: "u1" }, { kind: "msg", id: "m1", extra: '{"g":null}' }]);
    await s.addItems(rid, [{ kind: "trust", id: "u1" }]); // same row twice is kept (order matters)
    const again = new BackupStore(db);
    expect((await again.getState()).restoreId).toBe(rid);
    expect(await again.listItems(rid)).toEqual([{ kind: "trust", id: "u1" }, { kind: "msg", id: "m1", extra: '{"g":null}' }, { kind: "trust", id: "u1" }]);
    await again.endRestore(rid);
    expect((await again.getState()).restoreId).toBeNull();
    expect(await again.listItems(rid)).toEqual([]);
  });

  it("group store: delete one member row and a group's statements (rollback helpers)", async () => {
    const db = await freshDb();
    const gs = new GroupStore(db);
    const gid = randomUUID();
    await gs.upsertGroup({ id: gid, encryptedMetadata: null, createdByUserId: "me", createdAt: 1, myRole: "admin", lastMessagePreview: "", lastMessageAt: 0, unreadCount: 0 });
    await gs.upsertMember({ groupId: gid, userId: "a", username: "a", role: "member", joinedAt: 1, leftAt: null, authState: "quarantine", reviewState: "pending" });
    await gs.upsertMember({ groupId: gid, userId: "b", username: "b", role: "member", joinedAt: 1, leftAt: null });
    await gs.setMemberMik(gid, "a", { mismatch: true });
    await gs.appendMembershipOps(gid, [{ epoch: 1, body: new Uint8Array([1]), signature: signTestBytes("backup-024-op", new Uint8Array([1])), signerUserId: "me", signerDeviceId: "d" }]);
    await gs.deleteMember(gid, "a");
    expect((await gs.listMembers(gid, false)).map((m) => m.userId)).toEqual(["b"]);
    await gs.upsertMember({ groupId: gid, userId: "a", username: "a", role: "member", joinedAt: 1, leftAt: null });
    const a = (await gs.listMembers(gid, false)).find((m) => m.userId === "a");
    expect(a?.authState).toBe("legacy");
    expect(a?.mikMismatch).toBeFalsy();
    await gs.deleteMembershipOps(gid);
    expect(await gs.listMembershipOps(gid)).toEqual([]);
    expect(await gs.getGroup(gid)).not.toBeNull();
  });

  it("identity alerts: restore keeps time and seen state, skips duplicates, and remove deletes them for good", async () => {
    const db = await freshDb();
    const store = new IdentityAlertStore(() => 99, new SqlIdentityAlertPersistence(db));
    await store.hydrate();
    const id = "contact_device_added-1-" + randomUUID();
    const ids = await store.restore([
      { id, kind: "contact_device_added", title: "x", key: "k1", detail: "d", createdAt: 1, severity: "warning", seenAt: 5, userId: "u" },
      { id: id + "-dup", kind: "contact_device_added", title: "x", key: "k1", detail: "d", createdAt: 2, severity: "warning", seenAt: null, userId: "u" },
    ]);
    expect(ids).toEqual([id]);
    const reopened = new IdentityAlertStore(() => 99, new SqlIdentityAlertPersistence(db));
    await reopened.hydrate();
    expect(reopened.list().map((a) => [a.id, a.createdAt, a.seenAt])).toEqual([[id, 1, 5]]);
    await reopened.remove([id]);
    const third = new IdentityAlertStore(() => 99, new SqlIdentityAlertPersistence(db));
    await third.hydrate();
    expect(third.list()).toEqual([]);
  });
});
