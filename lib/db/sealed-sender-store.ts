/**
 * SEC-32: SQLCipher-backed store for sealed-sender state + one-time crash-safe migration from
 * legacy plaintext AsyncStorage keys (gdot_sealed_v1_<profileId>_*).
 *
 * Security contract:
 *  - Never writes to AsyncStorage (reads + deletes only, solely to retire legacy keys).
 *  - If the DB is locked/closed, CRUD throws DbLockedError and migration defers without
 *    reading, deleting, or falling back to plaintext storage.
 *  - Migration writes to SQLCipher first, reads back every migrated key to verify, removes
 *    the legacy AsyncStorage keys only after verification succeeds, and records
 *    legacy_migrated_at in SQLCipher so subsequent runs are no-ops.
 *  - Re-running after a partial crash at any step preserves existing DB rows (INSERT OR IGNORE /
 *    COALESCE) and completes cleanup without losing or duplicating data.
 *  - Database deletion on sign-out / duress wipe automatically erases all rows.
 */
import AsyncStorage from "@react-native-async-storage/async-storage";
import { DbLockedError } from "@/lib/db/db-errors";
import type { IDatabase } from "@/lib/db/database-types";
import type { SealedDeliveryPolicy, SealedSenderStateStore } from "@/lib/session/sealed-sender-service";

export const LEGACY_SEALED_SENDER_PREFIX = "gdot_sealed_v1_";

export function legacySealedSenderPrefix(profileId: string): string {
  return LEGACY_SEALED_SENDER_PREFIX + profileId + "_";
}

export interface LegacyAsyncStorageReader {
  getAllKeys(): Promise<readonly string[]>;
  getItem(key: string): Promise<string | null>;
  multiGet?(keys: readonly string[]): Promise<readonly (readonly [string, string | null])[]>;
  removeItem(key: string): Promise<void>;
  multiRemove?(keys: readonly string[]): Promise<void>;
}

export type LegacyMigrationStatus = "completed" | "already-migrated" | "deferred-locked";

export interface LegacySealedSenderMigrationResult {
  status: LegacyMigrationStatus;
  migratedOwnKey: boolean;
  migratedPolicy: boolean;
  migratedPeers: number;
  migratedGroups: number;
  removedKeys: number;
}

export interface SqlSealedSenderStoreOptions {
  /** When provided, runs the one-time legacy AsyncStorage -> SQLCipher migration after unlock. */
  legacyMigration?: {
    profileId: string;
    storage?: LegacyAsyncStorageReader;
  };
  clock?: () => number;
}

type StateRow = {
  own_delivery_key: string | null;
  policy: string;
  legacy_migrated_at: number | null;
};

type KeyRow = {
  key_base64: string;
};

type DeliveryKeyKind = "peer" | "group";

function normalizePolicy(raw: string | null | undefined): SealedDeliveryPolicy {
  return raw === "anyone" ? "anyone" : "contacts";
}

async function readLegacyEntries(
  storage: LegacyAsyncStorageReader,
  keys: readonly string[],
): Promise<[string, string | null][]> {
  if (keys.length === 0) return [];
  if (storage.multiGet) {
    const rows = await storage.multiGet(keys);
    return rows.map(([k, v]) => [k, v ?? null]);
  }
  const out: [string, string | null][] = [];
  for (const k of keys) {
    out.push([k, await storage.getItem(k)]);
  }
  return out;
}

async function removeLegacyKeys(
  storage: LegacyAsyncStorageReader,
  keys: readonly string[],
): Promise<void> {
  if (keys.length === 0) return;
  if (storage.multiRemove) {
    await storage.multiRemove(keys);
    return;
  }
  for (const k of keys) {
    await storage.removeItem(k);
  }
}

/**
 * Deletes any leftover legacy plaintext sealed-sender AsyncStorage keys.
 * Pass profileId to limit cleanup to a single profile; omit to clear all profiles.
 */
export async function clearLegacySealedSenderAsyncStorage(
  profileId?: string,
  storage: LegacyAsyncStorageReader = AsyncStorage,
): Promise<number> {
  try {
    const prefix = profileId ? legacySealedSenderPrefix(profileId) : LEGACY_SEALED_SENDER_PREFIX;
    const allKeys = await storage.getAllKeys();
    const toRemove = allKeys.filter((k) => k.startsWith(prefix));
    await removeLegacyKeys(storage, toRemove);
    return toRemove.length;
  } catch {
    return 0;
  }
}

export class SqlSealedSenderStore implements SealedSenderStateStore {
  private readonly clock: () => number;
  private readonly legacyConfig: { profileId: string; storage: LegacyAsyncStorageReader } | null;
  private legacyMigrationDone = false;
  private legacyMigrationInFlight: Promise<LegacySealedSenderMigrationResult> | null = null;

  constructor(
    private readonly db: IDatabase,
    opts: SqlSealedSenderStoreOptions = {},
  ) {
    this.clock = opts.clock ?? (() => Date.now());
    this.legacyConfig = opts.legacyMigration
      ? {
          profileId: opts.legacyMigration.profileId,
          storage: opts.legacyMigration.storage ?? AsyncStorage,
        }
      : null;
  }

  private assertOpen(): void {
    if (!this.db.isOpen()) {
      throw new DbLockedError("DB_LOCKED");
    }
  }

  private async getStateRowRaw(): Promise<StateRow | null> {
    return this.db.getFirst<StateRow>(
      `SELECT own_delivery_key, policy, legacy_migrated_at
       FROM sealed_sender_state WHERE id = 1`,
    );
  }

  private async getDeliveryKeyRaw(kind: DeliveryKeyKind, targetId: string): Promise<string | null> {
    const row = await this.db.getFirst<KeyRow>(
      `SELECT key_base64 FROM sealed_sender_delivery_keys
       WHERE kind = ? AND target_id = ?`,
      [kind, targetId],
    );
    return row?.key_base64 ?? null;
  }

  async isLegacyMigrationComplete(): Promise<boolean> {
    this.assertOpen();
    const row = await this.getStateRowRaw();
    return row?.legacy_migrated_at != null;
  }

  /**
   * Idempotent, crash-safe one-time migration from legacy plaintext AsyncStorage keys
   * (gdot_sealed_v1_<profileId>_*) into SQLCipher.
   *
   * Safe to call multiple times, concurrently, or while locked.
   */
  async migrateFromLegacyAsyncStorageIfNeeded(): Promise<LegacySealedSenderMigrationResult> {
    const empty = (status: LegacyMigrationStatus): LegacySealedSenderMigrationResult => ({
      status,
      migratedOwnKey: false,
      migratedPolicy: false,
      migratedPeers: 0,
      migratedGroups: 0,
      removedKeys: 0,
    });

    if (!this.legacyConfig) {
      this.legacyMigrationDone = true;
      return empty("already-migrated");
    }
    if (!this.db.isOpen()) {
      return empty("deferred-locked");
    }
    if (this.legacyMigrationDone) {
      return empty("already-migrated");
    }
    if (this.legacyMigrationInFlight) {
      return this.legacyMigrationInFlight;
    }

    const run = this.runLegacyMigration(this.legacyConfig.profileId, this.legacyConfig.storage);
    this.legacyMigrationInFlight = run;
    try {
      const result = await run;
      if (result.status === "completed" || result.status === "already-migrated") {
        this.legacyMigrationDone = true;
      }
      return result;
    } finally {
      this.legacyMigrationInFlight = null;
    }
  }

  private async runLegacyMigration(
    profileId: string,
    storage: LegacyAsyncStorageReader,
  ): Promise<LegacySealedSenderMigrationResult> {
    if (!this.db.isOpen()) {
      return {
        status: "deferred-locked",
        migratedOwnKey: false,
        migratedPolicy: false,
        migratedPeers: 0,
        migratedGroups: 0,
        removedKeys: 0,
      };
    }

    const existingBefore = await this.getStateRowRaw();
    if (existingBefore?.legacy_migrated_at != null) {
      return {
        status: "already-migrated",
        migratedOwnKey: false,
        migratedPolicy: false,
        migratedPeers: 0,
        migratedGroups: 0,
        removedKeys: 0,
      };
    }

    const prefix = legacySealedSenderPrefix(profileId);
    const allKeys = await storage.getAllKeys();
    const matchedKeys = allKeys.filter((k) => k.startsWith(prefix));
    const now = this.clock();

    if (matchedKeys.length === 0) {
      await this.db.run(
        `INSERT INTO sealed_sender_state (id, own_delivery_key, policy, legacy_migrated_at, updated_at)
         VALUES (1, NULL, 'contacts', ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           legacy_migrated_at = COALESCE(sealed_sender_state.legacy_migrated_at, excluded.legacy_migrated_at),
           updated_at = excluded.updated_at`,
        [now, now],
      );
      return {
        status: "completed",
        migratedOwnKey: false,
        migratedPolicy: false,
        migratedPeers: 0,
        migratedGroups: 0,
        removedKeys: 0,
      };
    }

    const entries = await readLegacyEntries(storage, matchedKeys);
    let ownKey: string | null = null;
    let policy: SealedDeliveryPolicy | null = null;
    const peers: [string, string][] = [];
    const groups: [string, string][] = [];

    for (const [key, value] of entries) {
      if (value == null || value.length === 0) continue;
      const suffix = key.slice(prefix.length);
      if (suffix === "own_key") {
        ownKey = value;
      } else if (suffix === "policy") {
        if (value === "anyone" || value === "contacts") policy = value;
      } else if (suffix.startsWith("peer_")) {
        const id = suffix.slice("peer_".length);
        if (id.length > 0) peers.push([id, value]);
      } else if (suffix.startsWith("grp_")) {
        const id = suffix.slice("grp_".length);
        if (id.length > 0) groups.push([id, value]);
      }
    }

    // Write inside a single transaction without overwriting newer DB state on partial-crash reruns.
    await this.db.withTransaction(async () => {
      await this.db.run(
        `INSERT OR IGNORE INTO sealed_sender_state (id, own_delivery_key, policy, legacy_migrated_at, updated_at)
         VALUES (1, ?, ?, NULL, ?)`,
        [ownKey, policy ?? "contacts", now],
      );
      if (ownKey != null) {
        await this.db.run(
          `UPDATE sealed_sender_state
           SET own_delivery_key = COALESCE(own_delivery_key, ?),
               updated_at = CASE WHEN own_delivery_key IS NULL THEN ? ELSE updated_at END
           WHERE id = 1`,
          [ownKey, now],
        );
      }
      for (const [id, keyBase64] of peers) {
        await this.db.run(
          `INSERT OR IGNORE INTO sealed_sender_delivery_keys (kind, target_id, key_base64, updated_at)
           VALUES ('peer', ?, ?, ?)`,
          [id, keyBase64, now],
        );
      }
      for (const [id, keyBase64] of groups) {
        await this.db.run(
          `INSERT OR IGNORE INTO sealed_sender_delivery_keys (kind, target_id, key_base64, updated_at)
           VALUES ('group', ?, ?, ?)`,
          [id, keyBase64, now],
        );
      }
    });

    // Verify every migrated record is readable from SQLCipher before deleting plaintext legacy keys.
    const verifiedState = await this.getStateRowRaw();
    if (!verifiedState) {
      throw new Error("SEC-32 migration verification failed: sealed_sender_state row missing");
    }
    if (ownKey != null && (!verifiedState.own_delivery_key || verifiedState.own_delivery_key.length === 0)) {
      throw new Error("SEC-32 migration verification failed: own_delivery_key missing in SQLCipher");
    }
    if (policy != null && verifiedState.policy !== "contacts" && verifiedState.policy !== "anyone") {
      throw new Error("SEC-32 migration verification failed: policy invalid in SQLCipher");
    }
    for (const [id] of peers) {
      const stored = await this.getDeliveryKeyRaw("peer", id);
      if (!stored) {
        throw new Error("SEC-32 migration verification failed: peer key missing in SQLCipher");
      }
    }
    for (const [id] of groups) {
      const stored = await this.getDeliveryKeyRaw("group", id);
      if (!stored) {
        throw new Error("SEC-32 migration verification failed: group key missing in SQLCipher");
      }
    }

    // Verification succeeded: delete plaintext legacy keys, then mark migration complete in SQLCipher.
    await removeLegacyKeys(storage, matchedKeys);
    await this.db.run(
      `UPDATE sealed_sender_state
       SET legacy_migrated_at = COALESCE(legacy_migrated_at, ?),
           updated_at = ?
       WHERE id = 1`,
      [now, now],
    );

    return {
      status: "completed",
      migratedOwnKey: ownKey != null,
      migratedPolicy: policy != null,
      migratedPeers: peers.length,
      migratedGroups: groups.length,
      removedKeys: matchedKeys.length,
    };
  }

  private async ensureReady(): Promise<void> {
    this.assertOpen();
    if (this.legacyConfig && !this.legacyMigrationDone) {
      const res = await this.migrateFromLegacyAsyncStorageIfNeeded();
      if (res.status === "deferred-locked") {
        throw new DbLockedError("DB_LOCKED");
      }
    }
  }

  async getOwnDeliveryKey(): Promise<string | null> {
    await this.ensureReady();
    const row = await this.getStateRowRaw();
    return row?.own_delivery_key ?? null;
  }

  async setOwnDeliveryKey(keyBase64: string): Promise<void> {
    await this.ensureReady();
    const now = this.clock();
    await this.db.run(
      `INSERT INTO sealed_sender_state (id, own_delivery_key, policy, legacy_migrated_at, updated_at)
       VALUES (1, ?, 'contacts', NULL, ?)
       ON CONFLICT(id) DO UPDATE SET
         own_delivery_key = excluded.own_delivery_key,
         updated_at = excluded.updated_at`,
      [keyBase64, now],
    );
  }

  async getPolicy(): Promise<SealedDeliveryPolicy> {
    await this.ensureReady();
    const row = await this.getStateRowRaw();
    return normalizePolicy(row?.policy);
  }

  async setPolicy(policy: SealedDeliveryPolicy): Promise<void> {
    await this.ensureReady();
    const normalized = normalizePolicy(policy);
    const now = this.clock();
    await this.db.run(
      `INSERT INTO sealed_sender_state (id, own_delivery_key, policy, legacy_migrated_at, updated_at)
       VALUES (1, NULL, ?, NULL, ?)
       ON CONFLICT(id) DO UPDATE SET
         policy = excluded.policy,
         updated_at = excluded.updated_at`,
      [normalized, now],
    );
  }

  async getPeerDeliveryKey(deviceId: string): Promise<string | null> {
    await this.ensureReady();
    return this.getDeliveryKeyRaw("peer", deviceId);
  }

  async setPeerDeliveryKey(deviceId: string, keyBase64: string, updatedAt?: number): Promise<void> {
    await this.ensureReady();
    const ts = updatedAt ?? this.clock();
    await this.db.run(
      `INSERT INTO sealed_sender_delivery_keys (kind, target_id, key_base64, updated_at)
       VALUES ('peer', ?, ?, ?)
       ON CONFLICT(kind, target_id) DO UPDATE SET
         key_base64 = excluded.key_base64,
         updated_at = excluded.updated_at`,
      [deviceId, keyBase64, ts],
    );
  }

  async getPeerDeliveryKeyUpdatedAt(deviceId: string): Promise<number> {
    await this.ensureReady();
    const row = await this.db.getFirst<{ updated_at: number }>(
      `SELECT updated_at FROM sealed_sender_delivery_keys WHERE kind = 'peer' AND target_id = ?`,
      [deviceId],
    );
    return typeof row?.updated_at === "number" ? row.updated_at : 0;
  }

  async deletePeerDeliveryKey(deviceId: string): Promise<void> {
    await this.ensureReady();
    await this.db.run(
      `DELETE FROM sealed_sender_delivery_keys WHERE kind = 'peer' AND target_id = ?`,
      [deviceId],
    );
  }

  async getGroupDeliveryKey(groupId: string): Promise<string | null> {
    await this.ensureReady();
    return this.getDeliveryKeyRaw("group", groupId);
  }

  async setGroupDeliveryKey(groupId: string, keyBase64: string, updatedAt?: number): Promise<void> {
    await this.ensureReady();
    await this.db.withTransaction(async () => {
      await this.db.run(
        `INSERT INTO sealed_sender_delivery_keys (kind, target_id, key_base64, updated_at)
         VALUES ('group', ?, ?, ?)
         ON CONFLICT(kind, target_id) DO UPDATE SET
           key_base64 = excluded.key_base64,
           updated_at = excluded.updated_at`,
        [groupId, keyBase64, updatedAt ?? this.clock()],
      );
      await this.db.run(
        `DELETE FROM sealed_sender_group_key_cleared WHERE group_id = ?`,
        [groupId],
      );
    });
  }

  async deleteGroupDeliveryKey(groupId: string, clearedAt?: number): Promise<void> {
    await this.ensureReady();
    await this.db.withTransaction(async () => {
      await this.db.run(
        `DELETE FROM sealed_sender_delivery_keys WHERE kind = 'group' AND target_id = ?`,
        [groupId],
      );
      await this.db.run(
        `INSERT INTO sealed_sender_group_key_cleared (group_id, cleared_at)
         VALUES (?, ?)
         ON CONFLICT(group_id) DO UPDATE SET
           cleared_at = excluded.cleared_at`,
        [groupId, clearedAt ?? this.clock()],
      );
    });
  }

  async getGroupDeliveryKeyClearedAt(groupId: string): Promise<number | null> {
    await this.ensureReady();
    const row = await this.db.getFirst<{ cleared_at: number }>(
      `SELECT cleared_at FROM sealed_sender_group_key_cleared WHERE group_id = ?`,
      [groupId],
    );
    return typeof row?.cleared_at === 'number' ? row.cleared_at : null;
  }

  async getGroupDeliveryKeyUpdatedAt(groupId: string): Promise<number> {
    await this.ensureReady();
    const row = await this.db.getFirst<{ updated_at: number }>(
      `SELECT updated_at FROM sealed_sender_delivery_keys WHERE kind = 'group' AND target_id = ?`,
      [groupId],
    );
    return typeof row?.updated_at === 'number' ? row.updated_at : 0;
  }

  async clear(): Promise<void> {
    this.assertOpen();
    await this.db.withTransaction(async () => {
      await this.db.run(`DELETE FROM sealed_sender_delivery_keys`);
      await this.db.run(`DELETE FROM sealed_sender_group_key_cleared`);
      await this.db.run(`DELETE FROM sealed_sender_state`);
    });
    this.legacyMigrationDone = false;
  }
}
