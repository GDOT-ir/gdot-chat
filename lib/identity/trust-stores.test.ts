import { signTestBytes } from "@/lib/test/sign-test-helper";
/**
 * Step 9 persistence: migration 016, contact_trust, identity_alerts and kt_heads against a real
 * SQLite engine (system sqlite3 CLI) and their in-memory twins. Each test owns a fresh database.
 */
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";

import { randomBytes } from "@noble/hashes/utils";
import { afterEach, describe, expect, it } from "vitest";

import { MIGRATIONS_TABLE } from "@/lib/db/constants";
import { LATEST_MIGRATION_VERSION, MigrationRunner } from "@/lib/db/migration-runner";
import { ContactTrustStore, MemoryContactTrustStore, type ContactTrust, type IContactTrustStore } from "@/lib/identity/contact-trust-store";
import {
  IdentityAlertStore,
  MemoryIdentityAlertPersistence,
  SqlIdentityAlertPersistence,
  type IdentityAlertPersistence,
} from "@/lib/identity/identity-alerts";
import { SqlKtStateStore } from "@/lib/identity/kt-state-store";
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
async function migratedDb() {
  const db = new SqliteCliDatabase();
  open.push(db);
  await db.open();
  await new MigrationRunner().runMigrations(db);
  return db;
}
afterEach(async () => {
  for (const db of open.splice(0)) await db.deleteDatabase();
});

function trust(over: Partial<ContactTrust> = {}): ContactTrust {
  return {
    userId: randomUUID(),
    mikPublic: randomBytes(32),
    pinnedAt: 1000,
    ackVersion: 3,
    crossSig: null,
    crossSignedAt: null,
    strict: false,
    mikChangedTo: null,
    legacyChecked: false,
    ...over,
  };
}

describe.skipIf(!hasSqlite)("migration 016 on real SQLite", () => {
  it("adds the step-9 columns and keeps a contact_trust row written before it", async () => {
    const db = new SqliteCliDatabase();
    open.push(db);
    await db.open();
    await new MigrationRunner().runMigrations(db);
    // Roll back to 15 by rebuilding the two tables as 015 made them, with one old row.
    await db.run(`DROP TABLE contact_trust`);
    await db.run(`DROP TABLE identity_alerts`);
    await db.run(`CREATE TABLE contact_trust (user_id TEXT PRIMARY KEY NOT NULL, mik_public BLOB NOT NULL, pinned_at INTEGER NOT NULL, cross_signed_sig BLOB, strict INTEGER NOT NULL DEFAULT 0)`);
    await db.run(`CREATE TABLE identity_alerts (id TEXT PRIMARY KEY NOT NULL, user_id TEXT NOT NULL, kind TEXT NOT NULL, version INTEGER, created_at INTEGER NOT NULL, seen_at INTEGER)`);
    // Later migrations are additive and idempotent (IF NOT EXISTS), so they simply run again.
    await db.run(`DELETE FROM ${MIGRATIONS_TABLE} WHERE version >= 16`);
    const id = randomUUID();
    const mik = randomBytes(32);
    await db.run(`INSERT INTO contact_trust (user_id, mik_public, pinned_at, strict) VALUES (?, ?, ?, 1)`, [id, mik, 77]);
    await new MigrationRunner().runMigrations(db);
    const got = await new ContactTrustStore(db).get(id);
    expect(got).toMatchObject({ userId: id, pinnedAt: 77, strict: true, ackVersion: 0, crossSig: null, mikChangedTo: null, legacyChecked: false });
    expect(got!.mikPublic).toEqual(mik);
    const cols = (await db.getAll<{ name: string }>(`PRAGMA table_info(identity_alerts)`)).map((c) => c.name);
    expect(cols).toEqual(expect.arrayContaining(["alert_key", "detail", "severity", "source_json"]));
    expect((await db.getFirst<{ v: number }>(`SELECT MAX(version) AS v FROM ${MIGRATIONS_TABLE}`))!.v).toBe(LATEST_MIGRATION_VERSION);
  });
});

const trustBackends: [string, () => Promise<IContactTrustStore>][] = [["memory", async () => new MemoryContactTrustStore()]];
if (hasSqlite) trustBackends.push(["sqlite", async () => new ContactTrustStore(await migratedDb())]);

describe.each(trustBackends)("contact trust store (%s)", (_n, make) => {
  it("round-trips every field, replaces on save, lists and deletes", async () => {
    const s = await make();
    const a = trust({ crossSig: signTestBytes("trust-cross", new Uint8Array([1])), crossSignedAt: 55, strict: true, mikChangedTo: randomBytes(32), legacyChecked: true, ackVersion: 9 });
    const b = trust();
    await s.save(a);
    await s.save(b);
    expect(await s.get(a.userId)).toEqual(a);
    expect(await s.get(b.userId)).toEqual(b);
    await s.save({ ...a, strict: false, crossSig: null, crossSignedAt: null });
    expect(await s.get(a.userId)).toMatchObject({ strict: false, crossSig: null, crossSignedAt: null });
    expect((await s.list()).map((t) => t.userId).sort()).toEqual([a.userId, b.userId].sort());
    await s.delete(a.userId);
    expect(await s.get(a.userId)).toBeNull();
    expect(await s.get(randomUUID())).toBeNull();
  });
});

const alertBackends: [string, () => Promise<IdentityAlertPersistence>][] = [["memory", async () => new MemoryIdentityAlertPersistence()]];
if (hasSqlite) alertBackends.push(["sqlite", async () => new SqlIdentityAlertPersistence(await migratedDb())]);

describe.each(alertBackends)("identity alerts persistence (%s)", (_n, make) => {
  it("alerts and their acknowledgement survive a restart; duplicates stay single", async () => {
    const p = await make();
    let t = 100;
    const first = new IdentityAlertStore(() => t++, p);
    const u = randomUUID();
    const a = first.raise({ kind: "contact_device_added", key: `${u}:d1`, userId: u, version: 2, detail: "new", source: { userId: u, deviceId: "d1", channel: "server" } });
    first.raise({ kind: "contact_device_added", key: `${u}:d1`, userId: u, detail: "dup" });
    first.raise({ kind: "kt_fork", key: "r1", detail: "fork" });
    expect(first.markSeenFor(u)).toBe(1);
    await first.flush();

    const second = new IdentityAlertStore(() => 999, p);
    await second.hydrate();
    const all = second.list();
    expect(all.map((x) => x.kind)).toEqual(["contact_device_added", "kt_fork"]);
    expect(all[0]).toMatchObject({ id: a.id, userId: u, version: 2, detail: "new", severity: "warning", title: "new device", source: { userId: u, deviceId: "d1", channel: "server" } });
    expect(all[0]!.seenAt).toBe(a.seenAt);
    expect(all[1]).toMatchObject({ severity: "critical", seenAt: null });
    expect(second.unseenFor(u)).toEqual([]);
    // Raising an already-persisted alert again is still a no-op after the restart.
    second.raise({ kind: "kt_fork", key: "r1", detail: "again" });
    await second.flush();
    expect((await p.loadAll()).length).toBe(2);
  });
});

describe.skipIf(!hasSqlite)("kt_heads store", () => {
  it("returns null when empty, keeps only the newest head, round-trips bytes", async () => {
    const s = new SqlKtStateStore(await migratedDb());
    expect(await s.load()).toBeNull();
    const h1 = { treeSize: 3, root: randomBytes(32), issuedAt: 10, signature: signTestBytes("trust-sth", new Uint8Array([2])) };
    const h2 = { treeSize: 7, root: randomBytes(32), issuedAt: 20, signature: signTestBytes("trust-sth", new Uint8Array([2])) };
    await s.save(h1);
    expect(await s.load()).toEqual(h1);
    await s.save(h2);
    expect(await s.load()).toEqual(h2);
    const again = { ...h2, issuedAt: 30, signature: signTestBytes("trust-sth", new Uint8Array([2])) };
    await s.save(again);
    expect(await s.load()).toEqual(again);
  });
});
