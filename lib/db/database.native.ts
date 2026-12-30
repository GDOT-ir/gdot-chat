import { devLog, devWarn } from "@/lib/ui/logger";
import * as SQLite from "expo-sqlite";

import { activeProfileId } from "@/lib/servers/active-profile";
import { namesFor, profileSqlCipherKey, profileSqlCipherKeyBytes } from "@/lib/servers/profile-namespace";
import { DEFAULT_PROFILE_ID } from "@/lib/servers/profile-types";

import type { IDatabase, RunResult, SqlParams } from "./database-types";
import {
  DB_HANDLE_DEAD,
  DbLockedError,
  isDeadNativeHandleError,
  NativeDatabaseStillOpenError,
} from "./db-errors";
import { DbOperationGate } from "./db-operation-gate";
import { MigrationRunner } from "./migration-runner";
import {
  journalModeOf,
  SQLCIPHER_JOURNAL_MODE,
  sqlcipherPostKeyPragmas,
} from "./sqlcipher-open-pragmas";
import { bytesToHex, sqlcipherKeyPragma } from "./sql-utils";
import { removeSqliteSidecarFiles } from "./sqlite-sidecar-files";
import type { SqliteSidecarRemover } from "./sqlite-sidecar-paths";

export type { IDatabase, RunResult, SqlParams } from "./database-types";
export { DbLockedError, isDbLockedError, isQuietDbCancel } from "./db-errors";

const BUSY_TIMEOUT_MS = 5000;
/** deleteDatabase: delete attempts, each (after the first) preceded by one native force-release. */
export const DELETE_MAX_ATTEMPTS = 5;
/** One force-release closes at most this many leftover native references. */
export const FORCE_RELEASE_MAX_CLOSES = 8;

const isClosedResourceError = (e: unknown) => /access to closed resource/i.test(e instanceof Error ? e.message : String(e));
const isStillOpenError = (e: unknown) => /currently open|unable to delete database/i.test(e instanceof Error ? e.message : String(e));

export class SqlCipherDatabase implements IDatabase {
  private db: SQLite.SQLiteDatabase | null = null;
  private readonly gate = new DbOperationGate();
  /**
   * GC-16: the open in progress. Concurrent open() calls share it, so only one JS wrapper ever
   * exists for the (natively shared) handle — a second, orphaned wrapper closes the live native
   * database when it is garbage-collected.
   */
  private openPromise: Promise<void> | null = null;
  /** The close in progress; an open() waits for it so the two never interleave. */
  private closePromise: Promise<void> | null = null;
  private readonly deadHandleListeners = new Set<(error: unknown) => void>();

  /** `removeSidecars` is injectable for tests; the default removes the on-device files. */
  /**
   * Round 4: the database of one server profile. The default profile keeps the old file name and
   * key; another profile has its own file, keyed with HKDF(DB key, profile id) (one PIN for all).
   */
  private readonly dbName: string;

  constructor(
    private readonly removeSidecars: SqliteSidecarRemover = removeSqliteSidecarFiles,
    private readonly profileId: string = DEFAULT_PROFILE_ID,
  ) {
    this.dbName = namesFor(profileId).dbName;
  }

  /** WAL mode: the main file is gone, so its -wal / -shm (if a crash left them) must go too. */
  private async removeSidecarsQuietly(): Promise<void> {
    try {
      await this.removeSidecars(this.dbName);
    } catch {
      /* never fail a wipe on this */
    }
  }

  open(passphrase: string | Uint8Array): Promise<void> {
    return this.openInternal({ kind: "bytes", value: passphrase });
  }

  /**
   * D-03 / SEC-09 Phase 2: open SQLCipher using an opaque native key-vault handle.
   * expo-sqlite fetches the derived raw profile key (x'<64 hex>') straight from GdotNativeKeyVaultBridge
   * in native memory and passes it to exsqlite3_key_v2 — K never enters Hermes JS.
   */
  openWithNativeVault(vaultHandle: string): Promise<void> {
    return this.openInternal({ kind: "vault", handle: vaultHandle });
  }

  private openInternal(
    cred: { kind: "bytes"; value: string | Uint8Array } | { kind: "vault"; handle: string },
  ): Promise<void> {
    if (this.openPromise) return this.openPromise;
    const closing = this.closePromise;
    if (this.db && !closing) {
      this.gate.markOpen();
      return Promise.resolve();
    }
    const pending = (closing ? closing.catch(() => undefined) : Promise.resolve())
      .then(() => (this.db ? this.gate.markOpen() : this.openOnce(cred)))
      .finally(() => {
        if (this.openPromise === pending) this.openPromise = null;
      });
    this.openPromise = pending;
    return pending;
  }

  private async openOnce(
    cred: { kind: "bytes"; value: string | Uint8Array } | { kind: "vault"; handle: string },
    canRetry = true,
  ): Promise<void> {
    this.gate.markOpen();
    const handle = await SQLite.openDatabaseAsync(this.dbName);
    try {
      const keyable = handle as SQLite.SQLiteDatabase & {
        applyKeyBytesAsync?: (keyBytes: Uint8Array, databaseName?: string) => Promise<void>;
        applyKeyFromNativeVaultAsync?: (vaultHandle: string, profileId?: string, databaseName?: string) => Promise<void>;
      };
      if (cred.kind === "vault") {
        if (typeof keyable.applyKeyFromNativeVaultAsync !== "function") {
          throw new Error("Native key-vault SQLCipher bridge is unavailable in this build");
        }
        await keyable.applyKeyFromNativeVaultAsync(cred.handle, this.profileId);
      } else if (typeof keyable.applyKeyBytesAsync === "function") {
        // SEC-09 Phase 2: pass SQLCipher key bytes directly to sqlite3_key_v2 without creating
        // a PRAGMA SQL string or JS hex string on the Hermes heap.
        const keyBytes = profileSqlCipherKeyBytes(cred.value, this.profileId);
        try {
          await keyable.applyKeyBytesAsync(keyBytes);
        } finally {
          keyBytes.fill(0);
        }
      } else {
        // Fallback for non-native / mocked SQLite environments without the patched native bridge.
        const passphraseStr = typeof cred.value === "string" ? cred.value : bytesToHex(cred.value);
        await handle.execAsync(sqlcipherKeyPragma(profileSqlCipherKey(passphraseStr, this.profileId)));
      }
      for (const pragma of sqlcipherPostKeyPragmas(BUSY_TIMEOUT_MS)) {
        await handle.execAsync(pragma);
      }
      const secureRow = await handle.getFirstAsync<{ secure_delete: number }>(
        "PRAGMA secure_delete",
      );
      const secureDelete = secureRow
        ? Number(
            (secureRow as { secure_delete?: number }).secure_delete ??
              Object.values(secureRow)[0],
          )
        : NaN;
      if (secureDelete !== 1) {
        throw new Error(
          `PRAGMA secure_delete expected 1 after open, got ${String(secureDelete)}`,
        );
      }
      if (__DEV__) {
        devLog("[SqlCipher] PRAGMA secure_delete =", secureDelete);
      }
      // WAL is a speed-up, not a security property: a driver that refuses it (e.g. an
      // in-memory database) keeps working in its default journal mode.
      const journalMode = journalModeOf(
        await handle.getFirstAsync<Record<string, unknown>>("PRAGMA journal_mode"),
      );
      if (__DEV__ && journalMode !== SQLCIPHER_JOURNAL_MODE) {
        devWarn("[SqlCipher] PRAGMA journal_mode =", journalMode, "(expected wal)");
      }
      this.db = handle;
      const runner = new MigrationRunner();
      const self: IDatabase = this;
      await runner.runMigrations(self);
      await this.getFirst("SELECT count(*) as c FROM sqlite_master");
    } catch (e) {
      // A failed open leaves nothing behind: the next open() starts from scratch.
      if (this.db === handle) this.db = null;
      try {
        await handle.closeAsync();
      } catch {
        // Could not close: drain every native reference so the next open starts from scratch.
        await this.forceReleaseNative().catch(() => undefined);
      }
      if (canRetry && isDeadNativeHandleError(e)) {
        // open() was handed the cached, already-dead native object: drop every reference, retry once.
        await this.forceReleaseNative().catch(() => undefined);
        return this.openOnce(cred, false);
      }
      throw e;
    }
  }

  close(): Promise<void> {
    if (this.closePromise) return this.closePromise;
    const closing = this.closeOnce().finally(() => {
      if (this.closePromise === closing) this.closePromise = null;
    });
    this.closePromise = closing;
    return closing;
  }

  private async closeOnce(): Promise<void> {
    // Never close underneath an open in progress (that would orphan its handle).
    const pending = this.openPromise;
    if (pending) await pending.catch(() => undefined);
    await this.gate.closeExclusive(async () => {
      const handle = this.db;
      if (!handle) return;
      // The JS handle is dropped only once the native close succeeded (or the native side is
      // already gone): a failed close keeps it, so the next close() / deleteDatabase() retries.
      let lastError: unknown;
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          await handle.closeAsync();
          this.db = null;
          return;
        } catch (e) {
          lastError = e;
          if (isClosedResourceError(e) || isDeadNativeHandleError(e)) {
            // Already closed / dead natively: make sure no cached native object survives.
            this.db = null;
            await this.forceReleaseNative().catch(() => undefined);
            return;
          }
        }
      }
      throw lastError;
    });
  }

  /**
   * expo-sqlite keeps one reference-counted native object per path; an extra open (a second JS
   * wrapper, e.g. after Fast Refresh) or a garbage-collected wrapper leaves a reference behind and
   * `deleteDatabaseAsync` then fails with "currently open". Open a wrapper and close it until the
   * native cache entry is gone (the next close throws "closed resource" or is a no-op). Only
   * this profile's database file is touched, and at most {@link FORCE_RELEASE_MAX_CLOSES} closes are made.
   */
  private async forceReleaseNative(): Promise<void> {
    const wrapper = await SQLite.openDatabaseAsync(this.dbName);
    for (let i = 0; i < FORCE_RELEASE_MAX_CLOSES; i++) {
      try {
        await wrapper.closeAsync();
      } catch {
        return; // closed already (or dead): nothing left to release through this wrapper
      }
    }
  }

  async deleteDatabase(): Promise<void> {
    let closeError: unknown;
    try {
      await this.close();
    } catch (e) {
      closeError = e; // keep going: the force-release below may still free the native handle
    }
    let stillOpen: unknown = closeError;
    for (let attempt = 1; attempt <= DELETE_MAX_ATTEMPTS; attempt++) {
      if (attempt > 1) {
        try {
          await this.forceReleaseNative();
        } catch (e) {
          stillOpen = e;
        }
      }
      try {
        await SQLite.deleteDatabaseAsync(this.dbName);
        this.db = null; // whatever handle was kept is gone with the file
        await this.removeSidecarsQuietly();
        return;
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        // Fresh installs have no on-disk DB yet; treat missing file as success.
        if (/not found/i.test(msg)) {
          this.db = null;
          await this.removeSidecarsQuietly();
          return;
        }
        if (!isStillOpenError(e)) throw e;
        stillOpen = e;
      }
    }
    throw new NativeDatabaseStillOpenError(DELETE_MAX_ATTEMPTS, stillOpen);
  }

  isOpen(): boolean {
    return this.db !== null;
  }

  onDeadHandle(listener: (error: unknown) => void): () => void {
    this.deadHandleListeners.add(listener);
    return () => {
      this.deadHandleListeners.delete(listener);
    };
  }

  /**
   * Run one native call on the current handle. A dead native handle (GC-16) is dropped, reported
   * once to the onDeadHandle listeners, and surfaces as a quiet {@link DbLockedError}.
   */
  private async native<T>(call: (db: SQLite.SQLiteDatabase) => Promise<T>): Promise<T> {
    const handle = this.db;
    if (!handle) throw new DbLockedError();
    try {
      return await call(handle);
    } catch (e) {
      if (!isDeadNativeHandleError(e)) throw e;
      if (this.db === handle) {
        this.db = null;
        // Release the cached native object too, or the next open() would get the same dead one.
        // open() waits for this (closePromise), so it truly reopens.
        const releasing = this.forceReleaseNative()
          .catch(() => undefined)
          .finally(() => {
            if (this.closePromise === releasing) this.closePromise = null;
          });
        this.closePromise = releasing;
        await releasing;
        for (const listener of [...this.deadHandleListeners]) {
          try {
            listener(e);
          } catch {
            // A listener must not turn the quiet cancel into a crash.
          }
        }
      }
      throw new DbLockedError(DB_HANDLE_DEAD);
    }
  }

  async run(sql: string, params: SqlParams = []): Promise<RunResult> {
    return this.gate.runExclusive(async () => {
      const result = await this.native((db) => db.runAsync(sql, params));
      return {
        changes: result.changes,
        lastInsertRowId: result.lastInsertRowId,
      };
    });
  }

  async getFirst<T>(sql: string, params: SqlParams = []): Promise<T | null> {
    return this.gate.runExclusive(async () => {
      return (await this.native((db) => db.getFirstAsync<T>(sql, params))) ?? null;
    });
  }

  async getAll<T>(sql: string, params: SqlParams = []): Promise<T[]> {
    return this.gate.runExclusive(async () => {
      return this.native((db) => db.getAllAsync<T>(sql, params));
    });
  }

  async withTransaction<T>(fn: () => Promise<T>): Promise<T> {
    return this.gate.runExclusive(async () => {
      await this.native((db) => db.runAsync("BEGIN IMMEDIATE"));
      try {
        const result = await fn();
        await this.native((db) => db.runAsync("COMMIT"));
        return result;
      } catch (e) {
        // A dead handle has no transaction left to roll back.
        if (this.db) await this.native((db) => db.runAsync("ROLLBACK"));
        throw e;
      }
    });
  }
}

const SINGLETON_KEY = "__gdotSqlCipherDatabase__";
type SingletonHolder = typeof globalThis & { [SINGLETON_KEY]?: SqlCipherDatabase };

/**
 * One SqlCipherDatabase per JS runtime. Fast Refresh re-evaluates this module (and every importer
 * such as app-services); a fresh instance would open a second reference on the natively shared
 * handle and nobody would close the first. The surviving instance keeps its state but gets the
 * freshly loaded methods.
 */
export function getSqlCipherDatabase(): SqlCipherDatabase {
  const holder = globalThis as SingletonHolder;
  const existing = holder[SINGLETON_KEY];
  if (existing) {
    if (Object.getPrototypeOf(existing) !== SqlCipherDatabase.prototype) {
      Object.setPrototypeOf(existing, SqlCipherDatabase.prototype);
    }
    return existing;
  }
  const created = new SqlCipherDatabase(undefined, activeProfileId());
  holder[SINGLETON_KEY] = created;
  return created;
}

export const sqlCipherDatabase = getSqlCipherDatabase();
