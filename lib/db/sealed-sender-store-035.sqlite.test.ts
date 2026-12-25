import { execFileSync } from "node:child_process";
import { afterEach, describe, expect, it, vi } from "vitest";

import { DbLockedError } from "@/lib/db/db-errors";
import { LATEST_MIGRATION_VERSION, MigrationRunner } from "@/lib/db/migration-runner";
import {
  clearLegacySealedSenderAsyncStorage,
  legacySealedSenderPrefix,
  SqlSealedSenderStore,
  type LegacyAsyncStorageReader,
} from "@/lib/db/sealed-sender-store";
import { wipeProfileStorage } from "@/lib/servers/profile-wipe";
import { destructiveSignOut } from "@/lib/session/destructive-sign-out";
import { SqliteCliDatabase } from "@/lib/test/sqlite-cli-database";

const PROFILE_A = "default";
const PROFILE_B = "0123456789abcdef0123456789abcdef";

const hasSqlite = (() => {
  try {
    execFileSync("sqlite3", ["-version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

class FakeLegacyStorage implements LegacyAsyncStorageReader {
  readonly data = new Map<string, string>();
  getAllKeysCalls = 0;
  removeCalls = 0;
  failNextRemove = false;

  constructor(initial: Record<string, string> = {}) {
    for (const [k, v] of Object.entries(initial)) this.data.set(k, v);
  }

  async getAllKeys(): Promise<readonly string[]> {
    this.getAllKeysCalls += 1;
    return [...this.data.keys()];
  }

  async getItem(key: string): Promise<string | null> {
    return this.data.get(key) ?? null;
  }

  async multiGet(keys: readonly string[]): Promise<readonly (readonly [string, string | null])[]> {
    return keys.map((k) => [k, this.data.get(k) ?? null]);
  }

  async removeItem(key: string): Promise<void> {
    if (this.failNextRemove) {
      this.failNextRemove = false;
      throw new Error("simulated crash before removeItem");
    }
    this.removeCalls += 1;
    this.data.delete(key);
  }

  async multiRemove(keys: readonly string[]): Promise<void> {
    if (this.failNextRemove) {
      this.failNextRemove = false;
      throw new Error("simulated crash before multiRemove");
    }
    this.removeCalls += 1;
    for (const k of keys) this.data.delete(k);
  }
}

const openDbs: SqliteCliDatabase[] = [];
afterEach(async () => {
  for (const db of openDbs.splice(0)) {
    try {
      await db.deleteDatabase();
    } catch {
      // already deleted by wipe test
    }
  }
});

async function freshDb(upTo?: number): Promise<SqliteCliDatabase> {
  const db = new SqliteCliDatabase();
  openDbs.push(db);
  await db.open();
  await new MigrationRunner().runMigrations(db, upTo === undefined ? {} : { upTo });
  return db;
}

describe.skipIf(!hasSqlite)("SEC-32: SqlSealedSenderStore & migration 035 (SQLite)", () => {
  it("registers migration 035 and upgrades cleanly from migration 34", async () => {
    expect(LATEST_MIGRATION_VERSION).toBeGreaterThanOrEqual(35);
    const db = await freshDb(34);
    await new MigrationRunner().runMigrations(db);
    const tables = await db.getAll<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('sealed_sender_state', 'sealed_sender_delivery_keys') ORDER BY name",
    );
    expect(tables.map((t) => t.name)).toEqual(["sealed_sender_delivery_keys", "sealed_sender_state"]);
  });

  it("supports full CRUD for own key, policy, peer keys, and group keys", async () => {
    const db = await freshDb();
    const store = new SqlSealedSenderStore(db, { clock: () => 1000 });

    expect(await store.getOwnDeliveryKey()).toBeNull();
    expect(await store.getPolicy()).toBe("contacts");
    expect(await store.getPeerDeliveryKey("dev-1")).toBeNull();
    expect(await store.getGroupDeliveryKey("grp-1")).toBeNull();

    await store.setOwnDeliveryKey("ownKeyB64==");
    expect(await store.getOwnDeliveryKey()).toBe("ownKeyB64==");
    expect(await store.getPolicy()).toBe("contacts");

    await store.setPolicy("anyone");
    expect(await store.getPolicy()).toBe("anyone");
    expect(await store.getOwnDeliveryKey()).toBe("ownKeyB64==");

    await store.setOwnDeliveryKey("rotatedKeyB64==");
    expect(await store.getOwnDeliveryKey()).toBe("rotatedKeyB64==");
    expect(await store.getPolicy()).toBe("anyone");

    await store.setPeerDeliveryKey("dev-1", "peerKey1==");
    await store.setPeerDeliveryKey("dev-2", "peerKey2==");
    await store.setGroupDeliveryKey("grp-1", "grpKey1==");
    expect(await store.getPeerDeliveryKey("dev-1")).toBe("peerKey1==");
    expect(await store.getPeerDeliveryKey("dev-2")).toBe("peerKey2==");
    expect(await store.getGroupDeliveryKey("grp-1")).toBe("grpKey1==");

    await store.setPeerDeliveryKey("dev-1", "peerKey1Updated==");
    await store.setGroupDeliveryKey("grp-1", "grpKey1Updated==");
    expect(await store.getPeerDeliveryKey("dev-1")).toBe("peerKey1Updated==");
    expect(await store.getGroupDeliveryKey("grp-1")).toBe("grpKey1Updated==");

    await store.deletePeerDeliveryKey("dev-1");
    expect(await store.getPeerDeliveryKey("dev-1")).toBeNull();
    expect(await store.getPeerDeliveryKey("dev-2")).toBe("peerKey2==");
    expect(await store.getGroupDeliveryKey("grp-1")).toBe("grpKey1Updated==");

    await store.clear();
    expect(await store.getOwnDeliveryKey()).toBeNull();
    expect(await store.getPolicy()).toBe("contacts");
    expect(await store.getPeerDeliveryKey("dev-2")).toBeNull();
    expect(await store.getGroupDeliveryKey("grp-1")).toBeNull();
  });

  it("uses primary-key lookups with no full table scans", async () => {
    const db = await freshDb();
    const store = new SqlSealedSenderStore(db);
    await store.setOwnDeliveryKey("k");
    await store.setPeerDeliveryKey("d1", "p1");
    await store.setGroupDeliveryKey("g1", "gk1");

    const plans = await Promise.all([
      db.getAll<{ detail: string }>("EXPLAIN QUERY PLAN SELECT own_delivery_key, policy, legacy_migrated_at FROM sealed_sender_state WHERE id = 1"),
      db.getAll<{ detail: string }>("EXPLAIN QUERY PLAN SELECT key_base64 FROM sealed_sender_delivery_keys WHERE kind = 'peer' AND target_id = 'd1'"),
      db.getAll<{ detail: string }>("EXPLAIN QUERY PLAN DELETE FROM sealed_sender_delivery_keys WHERE kind = 'peer' AND target_id = 'd1'"),
    ]);
    for (const rows of plans) {
      for (const row of rows) {
        expect(row.detail).not.toMatch(/^SCAN\s+(sealed_sender_state|sealed_sender_delivery_keys)\b/);
      }
    }
  });

  it("fresh install marks legacy migration complete with default state", async () => {
    const db = await freshDb();
    const storage = new FakeLegacyStorage({ unrelated_pref: "dark" });
    const store = new SqlSealedSenderStore(db, {
      legacyMigration: { profileId: PROFILE_A, storage },
      clock: () => 5000,
    });

    const first = await store.migrateFromLegacyAsyncStorageIfNeeded();
    expect(first).toEqual({
      status: "completed",
      migratedOwnKey: false,
      migratedPolicy: false,
      migratedPeers: 0,
      migratedGroups: 0,
      removedKeys: 0,
    });
    expect(await store.isLegacyMigrationComplete()).toBe(true);
    expect(storage.data.get("unrelated_pref")).toBe("dark");

    const second = await store.migrateFromLegacyAsyncStorageIfNeeded();
    expect(second.status).toBe("already-migrated");
    expect(storage.getAllKeysCalls).toBe(1);
  });

  it("upgrades existing legacy AsyncStorage keys for only the active profile, verifies, and deletes them", async () => {
    const db = await freshDb();
    const pA = legacySealedSenderPrefix(PROFILE_A);
    const pB = legacySealedSenderPrefix(PROFILE_B);
    const storage = new FakeLegacyStorage({
      [pA + "own_key"]: "ownA==",
      [pA + "policy"]: "anyone",
      [pA + "peer_dev-1"]: "peerA1==",
      [pA + "peer_dev-2"]: "peerA2==",
      [pA + "grp_grp-1"]: "grpA1==",
      [pB + "own_key"]: "ownB==",
      [pB + "peer_dev-9"]: "peerB9==",
      smash_theme_palette_v1: "default",
    });

    const store = new SqlSealedSenderStore(db, {
      legacyMigration: { profileId: PROFILE_A, storage },
      clock: () => 7000,
    });

    // Trigger automatically via normal read as well.
    expect(await store.getOwnDeliveryKey()).toBe("ownA==");
    expect(await store.getPolicy()).toBe("anyone");
    expect(await store.getPeerDeliveryKey("dev-1")).toBe("peerA1==");
    expect(await store.getPeerDeliveryKey("dev-2")).toBe("peerA2==");
    expect(await store.getGroupDeliveryKey("grp-1")).toBe("grpA1==");
    expect(await store.isLegacyMigrationComplete()).toBe(true);

    // Active profile legacy keys removed; other profile & UI prefs untouched.
    expect([...storage.data.keys()].sort()).toEqual([
      pB + "own_key",
      pB + "peer_dev-9",
      "smash_theme_palette_v1",
    ]);
  });

  it("recovers cleanly after a partial crash before AsyncStorage deletion without duplicating or overwriting", async () => {
    const db = await freshDb();
    const pA = legacySealedSenderPrefix(PROFILE_A);
    const storage = new FakeLegacyStorage({
      [pA + "own_key"]: "legacyOwn==",
      [pA + "policy"]: "anyone",
      [pA + "peer_dev-1"]: "legacyPeer1==",
      [pA + "grp_grp-1"]: "legacyGrp1==",
    });
    storage.failNextRemove = true;

    const firstInstance = new SqlSealedSenderStore(db, {
      legacyMigration: { profileId: PROFILE_A, storage },
      clock: () => 1000,
    });
    await expect(firstInstance.migrateFromLegacyAsyncStorageIfNeeded()).rejects.toThrow("simulated crash before multiRemove");

    // Legacy keys still exist because removal failed; DB already has verified data and migration is NOT marked done.
    expect(storage.data.has(pA + "own_key")).toBe(true);
    expect(await firstInstance.isLegacyMigrationComplete()).toBe(false);

    // Simulate a newer own key / policy written directly into DB before restart.
    await db.run(
      "UPDATE sealed_sender_state SET own_delivery_key = ?, policy = ? WHERE id = 1",
      ["newerOwn==", "contacts"],
    );

    // Fresh store instance reruns migration after restart.
    const secondInstance = new SqlSealedSenderStore(db, {
      legacyMigration: { profileId: PROFILE_A, storage },
      clock: () => 2000,
    });
    const res = await secondInstance.migrateFromLegacyAsyncStorageIfNeeded();
    expect(res.status).toBe("completed");
    expect(res.removedKeys).toBe(4);
    expect(await secondInstance.isLegacyMigrationComplete()).toBe(true);

    // Newer DB own key & policy preserved; peer/group rows not duplicated; legacy keys gone.
    expect(await secondInstance.getOwnDeliveryKey()).toBe("newerOwn==");
    expect(await secondInstance.getPolicy()).toBe("contacts");
    expect(await secondInstance.getPeerDeliveryKey("dev-1")).toBe("legacyPeer1==");
    expect(await secondInstance.getGroupDeliveryKey("grp-1")).toBe("legacyGrp1==");
    const countRow = await db.getFirst<{ c: number }>("SELECT COUNT(*) AS c FROM sealed_sender_delivery_keys");
    expect(countRow?.c).toBe(2);
    expect(storage.data.size).toBe(0);
  });

  it("handles partial crash after AsyncStorage deletion before marking complete", async () => {
    const db = await freshDb();
    await db.run(
      "INSERT INTO sealed_sender_state (id, own_delivery_key, policy, legacy_migrated_at, updated_at) VALUES (1, 'keptOwn==', 'anyone', NULL, 100)",
    );
    await db.run(
      "INSERT INTO sealed_sender_delivery_keys (kind, target_id, key_base64, updated_at) VALUES ('peer', 'd1', 'keptPeer==', 100)",
    );

    const storage = new FakeLegacyStorage();
    const store = new SqlSealedSenderStore(db, {
      legacyMigration: { profileId: PROFILE_A, storage },
      clock: () => 200,
    });
    const res = await store.migrateFromLegacyAsyncStorageIfNeeded();
    expect(res.status).toBe("completed");
    expect(await store.isLegacyMigrationComplete()).toBe(true);
    expect(await store.getOwnDeliveryKey()).toBe("keptOwn==");
    expect(await store.getPolicy()).toBe("anyone");
    expect(await store.getPeerDeliveryKey("d1")).toBe("keptPeer==");
  });

  it("keeps legacy AsyncStorage keys untouched if DB verification fails", async () => {
    const db = await freshDb();
    const pA = legacySealedSenderPrefix(PROFILE_A);
    const storage = new FakeLegacyStorage({
      [pA + "own_key"]: "ownA==",
      [pA + "peer_dev-1"]: "peerA1==",
    });

    // Simulate a DB write/read anomaly where verification sees no peer key.
    const origGetFirst = db.getFirst.bind(db);
    vi.spyOn(db, "getFirst").mockImplementation(async (sql, params) => {
      if (sql.includes("FROM sealed_sender_delivery_keys")) return null;
      return origGetFirst(sql, params);
    });

    const store = new SqlSealedSenderStore(db, {
      legacyMigration: { profileId: PROFILE_A, storage },
    });
    await expect(store.migrateFromLegacyAsyncStorageIfNeeded()).rejects.toThrow("verification failed");
    expect(storage.data.has(pA + "own_key")).toBe(true);
    expect(storage.data.has(pA + "peer_dev-1")).toBe(true);
    expect(storage.removeCalls).toBe(0);
    vi.restoreAllMocks();
  });

  it("defers migration and throws DbLockedError without touching AsyncStorage while DB is locked", async () => {
    const db = await freshDb();
    await db.close();

    const pA = legacySealedSenderPrefix(PROFILE_A);
    const storage = new FakeLegacyStorage({ [pA + "own_key"]: "secret==" });
    const store = new SqlSealedSenderStore(db, {
      legacyMigration: { profileId: PROFILE_A, storage },
    });

    const res = await store.migrateFromLegacyAsyncStorageIfNeeded();
    expect(res.status).toBe("deferred-locked");
    expect(storage.getAllKeysCalls).toBe(0);
    expect(storage.removeCalls).toBe(0);
    expect(storage.data.get(pA + "own_key")).toBe("secret==");

    await expect(store.getOwnDeliveryKey()).rejects.toBeInstanceOf(DbLockedError);
    await expect(store.setOwnDeliveryKey("x")).rejects.toBeInstanceOf(DbLockedError);
    await expect(store.getPolicy()).rejects.toBeInstanceOf(DbLockedError);
    await expect(store.setPolicy("anyone")).rejects.toBeInstanceOf(DbLockedError);
    await expect(store.getPeerDeliveryKey("d")).rejects.toBeInstanceOf(DbLockedError);
    await expect(store.setPeerDeliveryKey("d", "x")).rejects.toBeInstanceOf(DbLockedError);
    await expect(store.deletePeerDeliveryKey("d")).rejects.toBeInstanceOf(DbLockedError);
    await expect(store.getGroupDeliveryKey("g")).rejects.toBeInstanceOf(DbLockedError);
    await expect(store.setGroupDeliveryKey("g", "x")).rejects.toBeInstanceOf(DbLockedError);
  });

  it("leaves zero sealed-sender data in DB or AsyncStorage after destructiveSignOut and profile wipe", async () => {
    const db = await freshDb();
    const pA = legacySealedSenderPrefix(PROFILE_A);
    const pB = legacySealedSenderPrefix(PROFILE_B);
    const storage = new FakeLegacyStorage({
      [pA + "own_key"]: "legacyOwnA==",
      [pA + "peer_dev-1"]: "legacyPeerA==",
      [pB + "own_key"]: "legacyOwnB==",
    });

    // Active DB contains migrated/live sealed-sender secrets.
    const store = new SqlSealedSenderStore(db);
    await store.setOwnDeliveryKey("dbOwn==");
    await store.setPolicy("anyone");
    await store.setPeerDeliveryKey("peer-live", "dbPeer==");
    await store.setGroupDeliveryKey("grp-live", "dbGrp==");

    const wipeRes = await destructiveSignOut({
      authApi: { logout: async () => undefined },
      authStore: { getRefreshToken: async () => null, clear: async () => undefined },
      pendingRevokes: {
        list: async () => [],
        add: async () => undefined,
        remove: async () => undefined,
      },
      stopSync: async () => undefined,
      db,
      kekManager: { wipeKek: async () => undefined },
      wipeMedia: async () => undefined,
      clearCrashReports: async () => undefined,
      clearAccountExports: async () => undefined,
      resetStores: async () => {
        await clearLegacySealedSenderAsyncStorage(PROFILE_A, storage);
      },
    });
    expect(wipeRes.failures).toEqual([]);
    expect(db.isOpen()).toBe(false);
    expect(storage.data.has(pA + "own_key")).toBe(false);
    expect(storage.data.has(pA + "peer_dev-1")).toBe(false);
    // Other profile untouched by single-profile cleanup.
    expect(storage.data.has(pB + "own_key")).toBe(true);

    // Reopening a fresh database must have zero sealed-sender rows.
    const reopened = await freshDb();
    const reopenedStore = new SqlSealedSenderStore(reopened);
    expect(await reopenedStore.getOwnDeliveryKey()).toBeNull();
    expect(await reopenedStore.getPolicy()).toBe("contacts");
    expect(await reopenedStore.getPeerDeliveryKey("peer-live")).toBeNull();
    expect(await reopenedStore.getGroupDeliveryKey("grp-live")).toBeNull();

    // wipeProfileStorage also removes legacy sealed-sender keys for profile B.
    const pwRes = await wipeProfileStorage(PROFILE_B, {
      deleteDatabaseFile: async () => undefined,
      deleteHardwareKey: async () => undefined,
      deleteDirectory: async () => undefined,
      secureDelete: async () => undefined,
      asyncKeys: () => storage.getAllKeys(),
      asyncRemove: (keys) => storage.multiRemove(keys),
    });
    expect(pwRes.failures).toEqual([]);
    expect(storage.data.has(pB + "own_key")).toBe(false);
  });
});
