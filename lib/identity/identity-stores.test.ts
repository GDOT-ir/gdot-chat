/**
 * Migration 015 + the identity stores against a real SQLite engine (system sqlite3 CLI), and
 * parity with the in-memory twins the harness uses. Each test owns a fresh temp database and
 * builds its own account / device list fixtures.
 */
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";

import { randomBytes } from "@noble/hashes/utils";
import { afterEach, describe, expect, it } from "vitest";

import { MIGRATIONS_TABLE } from "@/lib/db/constants";
import { LATEST_MIGRATION_VERSION, MigrationRunner } from "@/lib/db/migration-runner";
import { DeviceListStore, MemoryDeviceListStore, type IDeviceListStore } from "@/lib/identity/device-list-store";
import { genesisDeviceList, mikAddDevice, mikRevokeDevice, sealDeviceName, type DeviceKeys } from "@/lib/identity/device-list";
import { listHash } from "@/lib/identity/hash";
import { deriveMik } from "@/lib/identity/mik";
import { MemoryOwnIdentityStore, OwnIdentityStore, type IOwnIdentityStore, type OwnIdentity } from "@/lib/identity/own-identity-store";
import { MemoryRemovalCosignStore, RemovalCosignStore, type IRemovalCosignStore } from "@/lib/identity/removal-cosign-store";
import { generateRecoveryEntropy } from "@/lib/identity/recovery-code";
import { p256PublicFromPrivate } from "@/lib/identity/signatures";
import { certifyUsk, generateUsk } from "@/lib/identity/usk";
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

function device(): DeviceKeys {
  return {
    deviceId: randomUUID(),
    identityKey: new Uint8Array([0x05, ...randomBytes(32)]),
    dskPublic: p256PublicFromPrivate(randomBytes(32)),
    hwLevel: "SE",
  };
}

async function chain3() {
  const mik = await deriveMik(generateRecoveryEntropy());
  const usk = generateUsk();
  const accountId = randomUUID();
  const account = { accountId, mikPublic: mik.publicKey, uskPublic: usk.publicKey, uskCertSig: certifyUsk(mik, accountId, usk.publicKey) };
  const a = device();
  const b = device();
  const t = Date.now();
  const v1 = genesisDeviceList({ mik, account, device: a, encName: sealDeviceName(usk.seed, a.deviceId, "A"), issuedAt: t }).signed;
  const v2 = mikAddDevice({ mik, prev: v1, device: b, encName: sealDeviceName(usk.seed, b.deviceId, "B"), issuedAt: t + 1 }).signed;
  const v3 = mikRevokeDevice({ mik, prev: v2, deviceId: b.deviceId, issuedAt: t + 2 }).signed;
  return { v1, v2, v3, accountId };
}

function identity(): OwnIdentity {
  return {
    userId: randomUUID(),
    deviceId: randomUUID(),
    accountId: randomUUID(),
    mikPublic: randomBytes(32),
    uskPublic: randomBytes(32),
    uskPrivateWrapped: randomBytes(60),
    dskAlias: `gdot.dsk.${randomUUID().slice(0, 4)}`,
    dskPublic: p256PublicFromPrivate(randomBytes(32)),
    hwLevel: "STRONGBOX",
    createdAt: Date.now(),
  };
}

describe.skipIf(!hasSqlite)("migration 015 on real SQLite", () => {
  it("creates the identity tables and index, records the latest version, and re-running is a no-op", async () => {
    const db = await migratedDb();
    const tables = (await db.getAll<{ name: string }>(`SELECT name FROM sqlite_master WHERE type IN ('table','index') ORDER BY name`)).map((r) => r.name);
    for (const t of ["own_identity", "device_lists", "kt_heads", "contact_trust", "identity_alerts", "idx_identity_alerts_user"]) {
      expect(tables).toContain(t);
    }
    const before = await db.getAll<{ version: number }>(`SELECT version FROM ${MIGRATIONS_TABLE} ORDER BY version`);
    expect(before.map((r) => r.version).at(-1)).toBe(LATEST_MIGRATION_VERSION);
    await new MigrationRunner().runMigrations(db);
    expect((await db.getFirst<{ n: number }>(`SELECT COUNT(*) AS n FROM ${MIGRATIONS_TABLE}`))!.n).toBe(LATEST_MIGRATION_VERSION);
  });

  it("upgrades a version-14 database without touching existing rows", async () => {
    const db = new SqliteCliDatabase();
    open.push(db);
    // Build v14 by running everything, then dropping 015 objects and the 015/016 markers.
    await new MigrationRunner().runMigrations(db);
    for (const t of ["own_identity", "device_lists", "kt_heads", "contact_trust", "identity_alerts"]) await db.run(`DROP TABLE ${t}`);
    await db.run(`DELETE FROM ${MIGRATIONS_TABLE} WHERE version >= 15`);
    const marker = randomUUID();
    await db.run(`CREATE TABLE IF NOT EXISTS upgrade_probe (v TEXT)`);
    await db.run(`INSERT INTO upgrade_probe (v) VALUES (?)`, [marker]);
    await new MigrationRunner().runMigrations(db);
    expect(await db.getFirst<{ v: string }>(`SELECT v FROM upgrade_probe`)).toEqual({ v: marker });
    expect(await new OwnIdentityStore(db).get()).toBeNull();
  });

  it("upgrades cleanly from migration 30 to 31 (pending_usk) without touching own_identity", async () => {
    expect(LATEST_MIGRATION_VERSION).toBeGreaterThanOrEqual(31);
    const db = await migratedDb();
    const store = new OwnIdentityStore(db);
    const existing = identity();
    await store.save(existing);

    // Simulate a version-30 database before migration 031 existed.
    await db.run(`DROP TABLE pending_usk`);
    await db.run(`DELETE FROM ${MIGRATIONS_TABLE} WHERE version >= 31`);

    await new MigrationRunner().runMigrations(db);
    expect(await store.get()).toEqual(existing);
    expect(await store.getPendingUsk()).toBeNull();

    const pending = { uskPublic: randomBytes(32), uskPrivateWrapped: randomBytes(60), listVersion: 4 };
    await store.savePendingUsk(pending);
    expect(await store.getPendingUsk()).toEqual(pending);
    expect(await store.get()).toEqual(existing);
  });

  it("upgrades cleanly from migration 31 to 32 (removal_cosign_requests) without touching own_identity", async () => {
    expect(LATEST_MIGRATION_VERSION).toBeGreaterThanOrEqual(32);
    const db = await migratedDb();
    const ownStore = new OwnIdentityStore(db);
    const existing = identity();
    await ownStore.save(existing);

    // Simulate a version-31 database before migration 032 existed.
    await db.run("DROP TABLE removal_cosign_requests");
    await db.run("DELETE FROM " + MIGRATIONS_TABLE + " WHERE version >= 32");

    await new MigrationRunner().runMigrations(db);
    expect(await ownStore.get()).toEqual(existing);

    const cosignStore = new RemovalCosignStore(db);
    expect(await cosignStore.list()).toEqual([]);
    const row = {
      requestId: "req-1",
      targetDeviceId: randomUUID(),
      firstDeviceId: randomUUID(),
      request: {
        requestId: "req-1",
        targetDeviceId: randomUUID(),
        firstDeviceId: randomUUID(),
        draftBodyBase64: "ZHVtbXk=",
        firstSignatureBase64: "c2ln",
      },
      receivedAt: 1_700_000_000_000,
    };
    await cosignStore.save(row);
    expect(await cosignStore.list()).toEqual([row]);
  });
});

type Stores = { own: IOwnIdentityStore; lists: IDeviceListStore; removalCosign: IRemovalCosignStore };
const backends: [string, () => Promise<Stores>][] = [
  [
    "memory",
    async () => ({
      own: new MemoryOwnIdentityStore(),
      lists: new MemoryDeviceListStore(),
      removalCosign: new MemoryRemovalCosignStore(),
    }),
  ],
];
if (hasSqlite) {
  backends.push([
    "sqlite",
    async () => {
      const db = await migratedDb();
      return {
        own: new OwnIdentityStore(db),
        lists: new DeviceListStore(db),
        removalCosign: new RemovalCosignStore(db),
      };
    },
  ]);
}

describe.each(backends)("identity stores (%s)", (_name, make) => {
  it("own identity: save / get round-trips every field; save replaces; clear empties", async () => {
    const { own } = await make();
    expect(await own.get()).toBeNull();
    const first = identity();
    await own.save(first);
    expect(await own.get()).toEqual(first);
    const second = identity();
    await own.save(second);
    expect(await own.get()).toEqual(second);
    await own.clear();
    expect(await own.get()).toBeNull();
  });

  it("pending USK (P2-09): save / get / replace / clearPendingUsk without touching active own_identity; clear empties both", async () => {
    const { own } = await make();
    const active = identity();
    await own.save(active);
    expect(await own.getPendingUsk()).toBeNull();

    const p1 = { uskPublic: randomBytes(32), uskPrivateWrapped: randomBytes(60), listVersion: 2 };
    await own.savePendingUsk(p1);
    expect(await own.getPendingUsk()).toEqual(p1);
    expect(await own.get()).toEqual(active);

    const p2 = { uskPublic: randomBytes(32), uskPrivateWrapped: randomBytes(60), listVersion: 3 };
    await own.savePendingUsk(p2);
    expect(await own.getPendingUsk()).toEqual(p2);
    expect(await own.get()).toEqual(active);

    await own.clearPendingUsk();
    expect(await own.getPendingUsk()).toBeNull();
    expect(await own.get()).toEqual(active);

    // Destructive clear() wipes both own_identity and pending_usk.
    await own.savePendingUsk(p2);
    await own.clear();
    expect(await own.get()).toBeNull();
    expect(await own.getPendingUsk()).toBeNull();
  });

  it("device lists: exact bytes, signer and sigs survive; latest / chain order; per-user clear", async () => {
    const { lists } = await make();
    const { v1, v2, v3 } = await chain3();
    const other = await chain3();
    const user = randomUUID();
    const otherUser = randomUUID();
    await lists.save(user, v3, 3);
    await lists.save(user, v1, 1);
    await lists.save(user, v2, 2);
    await lists.save(otherUser, other.v1, 9);

    const c = await lists.chain(user);
    expect(c.map((s) => s.signed.list.version)).toEqual([1, 2, 3]);
    expect(c.map((s) => s.verifiedAt)).toEqual([1, 2, 3]);
    for (const [stored, orig] of c.map((s, i) => [s, [v1, v2, v3][i]!] as const)) {
      expect(stored.signed.body).toEqual(orig.body);
      expect(stored.signed.signer).toEqual(orig.signer);
      expect(stored.signed.sigs).toEqual(orig.sigs);
      expect(stored.listHash).toEqual(listHash(orig.body));
      expect(stored.signed.list.accountId).toBe(orig.list.accountId);
    }
    expect((await lists.latest(user))!.signed.list.version).toBe(3);

    // Re-saving a version replaces it (e.g. re-verified later).
    await lists.save(user, v2, 22);
    expect((await lists.chain(user)).map((s) => s.verifiedAt)).toEqual([1, 22, 3]);

    await lists.clear(user);
    expect(await lists.chain(user)).toEqual([]);
    expect(await lists.latest(user)).toBeNull();
    expect((await lists.latest(otherUser))!.signed.list.accountId).toBe(other.accountId);
  });

  it("removal co-sign requests (P2-13): save / list order / delete / pruneBefore / clear", async () => {
    const { removalCosign } = await make();
    expect(await removalCosign.list()).toEqual([]);

    const mk = (id: string, receivedAt: number) => ({
      requestId: id,
      targetDeviceId: randomUUID(),
      firstDeviceId: randomUUID(),
      request: {
        requestId: id,
        targetDeviceId: randomUUID(),
        firstDeviceId: randomUUID(),
        draftBodyBase64: "Ym9keQ==",
        firstSignatureBase64: "c2ln",
      },
      receivedAt,
    });

    const r1 = mk("r1", 1000);
    const r2 = mk("r2", 2000);
    const r3 = mk("r3", 3000);
    await removalCosign.save(r3);
    await removalCosign.save(r1);
    await removalCosign.save(r2);
    expect((await removalCosign.list()).map((r) => r.requestId)).toEqual(["r1", "r2", "r3"]);

    await removalCosign.pruneBefore(1500);
    expect((await removalCosign.list()).map((r) => r.requestId)).toEqual(["r2", "r3"]);

    await removalCosign.delete("r2");
    expect((await removalCosign.list()).map((r) => r.requestId)).toEqual(["r3"]);

    await removalCosign.clear();
    expect(await removalCosign.list()).toEqual([]);
  });
});
