/**
 * PERF-16 (Option 1): throttled idle/background maintenance for the local SQLCipher database.
 *
 * Over weeks of chatting two things grow quietly:
 * - the FTS5 trigram index (`messages_fts`) collects many small b-tree segments and delete
 *   markers from inserts, edits and disappearing-message deletes, which slows search and bloats
 *   the file. `INSERT INTO messages_fts(messages_fts) VALUES ('optimize')` merges them into one
 *   compact index; `PRAGMA optimize` refreshes query-planner statistics.
 * - in WAL mode the `-wal` file only ever grows while the connection stays open: automatic
 *   checkpoints copy frames back but do not shrink the file. `PRAGMA wal_checkpoint(TRUNCATE)`
 *   copies everything back into the main file and truncates `-wal` to 0 bytes.
 *
 * {@link runDbMaintenance} is meant to be called fire-and-forget when the app leaves the
 * foreground. It never throws, never opens or wakes a closed/locked database, never overlaps
 * itself, and is throttled (FTS optimize at most once per 24 h, WAL truncate at most once per
 * 15 min by default). FTS optimize always runs before the WAL truncate so the pages it writes
 * are checkpointed and truncated in the same pass.
 */
import { devWarn } from "@/lib/ui/logger";
import type { IDatabase } from "./database-types";

export const DB_MAINTENANCE_WAL_INTERVAL_MS = 15 * 60 * 1000;
export const DB_MAINTENANCE_FTS_INTERVAL_MS = 24 * 60 * 60 * 1000;

export const FTS_OPTIMIZE_SQL = "INSERT INTO messages_fts(messages_fts) VALUES ('optimize')";
export const FTS_WORDS_OPTIMIZE_SQL = "INSERT INTO messages_fts_words(messages_fts_words) VALUES ('optimize')";
export const PRAGMA_OPTIMIZE_SQL = "PRAGMA optimize";
export const WAL_CHECKPOINT_TRUNCATE_SQL = "PRAGMA wal_checkpoint(TRUNCATE)";
const FTS_TABLE_EXISTS_SQL =
  "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'messages_fts'";
const FTS_WORDS_TABLE_EXISTS_SQL =
  "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'messages_fts_words'";

export type DbMaintenanceTarget = Pick<IDatabase, "isOpen" | "run" | "getFirst">;

export type DbMaintenanceSkipReason = "closed" | "in-flight" | "not-due" | "error";

export interface DbMaintenanceResult {
  ranWalCheckpoint: boolean;
  ranFtsOptimize: boolean;
  skippedReason?: DbMaintenanceSkipReason;
}

export interface DbMaintenanceOptions {
  /** Clock (injectable for tests). */
  now?: () => number;
  walIntervalMs?: number;
  ftsIntervalMs?: number;
  /** Ignore throttles (still respects closed DB and the in-flight guard). */
  force?: boolean;
}

export class DbMaintenanceScheduler {
  private inFlight = false;
  private lastWalCheckpointAt: number | null = null;
  private lastFtsOptimizeAt: number | null = null;
  private readonly now: () => number;
  private readonly walIntervalMs: number;
  private readonly ftsIntervalMs: number;

  constructor(options: DbMaintenanceOptions = {}) {
    this.now = options.now ?? (() => Date.now());
    this.walIntervalMs = options.walIntervalMs ?? DB_MAINTENANCE_WAL_INTERVAL_MS;
    this.ftsIntervalMs = options.ftsIntervalMs ?? DB_MAINTENANCE_FTS_INTERVAL_MS;
  }

  /** Observability: when each step last completed successfully (null = never). */
  getLastRun(): { lastWalCheckpointAt: number | null; lastFtsOptimizeAt: number | null } {
    return {
      lastWalCheckpointAt: this.lastWalCheckpointAt,
      lastFtsOptimizeAt: this.lastFtsOptimizeAt,
    };
  }

  /** Forget throttle history (e.g. after the database is wiped). */
  reset(): void {
    this.lastWalCheckpointAt = null;
    this.lastFtsOptimizeAt = null;
  }

  private isOpen(db: DbMaintenanceTarget | null | undefined): db is DbMaintenanceTarget {
    if (!db) return false;
    try {
      return db.isOpen() === true;
    } catch {
      return false;
    }
  }

  private due(last: number | null, intervalMs: number, t: number): boolean {
    if (last === null) return true;
    // A clock that jumped backwards (wall-clock change) must not block maintenance forever.
    if (t < last) return true;
    return t - last >= intervalMs;
  }

  private log(step: string): void {
    // Never log the error itself: SQLite messages can echo SQL text.
    if (__DEV__) devWarn(`[DbMaintenance] ${step} skipped (database busy, closing or unavailable)`);
  }

  async run(db: DbMaintenanceTarget | null | undefined, options: DbMaintenanceOptions = {}): Promise<DbMaintenanceResult> {
    if (this.inFlight) return { ranWalCheckpoint: false, ranFtsOptimize: false, skippedReason: "in-flight" };
    if (!this.isOpen(db)) return { ranWalCheckpoint: false, ranFtsOptimize: false, skippedReason: "closed" };

    const now = options.now ?? this.now;
    const t = now();
    const walInterval = options.walIntervalMs ?? this.walIntervalMs;
    const ftsInterval = options.ftsIntervalMs ?? this.ftsIntervalMs;
    const ftsDue = options.force === true || this.due(this.lastFtsOptimizeAt, ftsInterval, t);
    const walDue = options.force === true || this.due(this.lastWalCheckpointAt, walInterval, t);
    if (!ftsDue && !walDue) {
      return { ranWalCheckpoint: false, ranFtsOptimize: false, skippedReason: "not-due" };
    }

    this.inFlight = true;
    let ranFtsOptimize = false;
    let ranWalCheckpoint = false;
    let hadError = false;
    try {
      if (ftsDue) {
        try {
          const fts = await db.getFirst<{ name: string }>(FTS_TABLE_EXISTS_SQL);
          if (fts) await db.run(FTS_OPTIMIZE_SQL);
          const ftsWords = await db.getFirst<{ name: string }>(FTS_WORDS_TABLE_EXISTS_SQL);
          if (ftsWords) await db.run(FTS_WORDS_OPTIMIZE_SQL);
          await db.run(PRAGMA_OPTIMIZE_SQL);
          this.lastFtsOptimizeAt = t;
          ranFtsOptimize = true;
        } catch {
          hadError = true;
          this.log("FTS optimize");
        }
      }

      // Always after FTS optimize, and only while the DB is still open.
      if (walDue && this.isOpen(db)) {
        try {
          await db.run(WAL_CHECKPOINT_TRUNCATE_SQL);
          this.lastWalCheckpointAt = t;
          ranWalCheckpoint = true;
        } catch {
          hadError = true;
          this.log("WAL checkpoint");
        }
      } else if (walDue) {
        hadError = true;
      }
    } finally {
      this.inFlight = false;
    }

    const result: DbMaintenanceResult = { ranWalCheckpoint, ranFtsOptimize };
    if (!ranWalCheckpoint && !ranFtsOptimize) {
      result.skippedReason = hadError || !this.isOpen(db) ? (this.isOpen(db) ? "error" : "closed") : "error";
    }
    return result;
  }
}

/** App-wide scheduler (throttle history shared across background transitions). */
export const dbMaintenanceScheduler = new DbMaintenanceScheduler();

/** Run throttled maintenance on the shared scheduler. Never rejects. */
export function runDbMaintenance(
  db: DbMaintenanceTarget | null | undefined,
  options?: DbMaintenanceOptions,
): Promise<DbMaintenanceResult> {
  return dbMaintenanceScheduler.run(db, options).catch(
    (): DbMaintenanceResult => ({ ranWalCheckpoint: false, ranFtsOptimize: false, skippedReason: "error" }),
  );
}
