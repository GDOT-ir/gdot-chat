/**
 * Post-key PRAGMA statements applied on every SQLCipher open (order matters: all after
 * `PRAGMA key`; busy_timeout before the journal switch so it can wait on a busy file).
 *
 * journal_mode = WAL: commits append to the (SQLCipher-encrypted) write-ahead log instead of
 * rewriting a rollback journal, so the many small writes of sync (message rows, receipts, acks,
 * outbox) are much cheaper and a read never waits on a journal rewrite. synchronous stays at its
 * FULL default (a committed message survives power loss before the server envelope is acked).
 * secure_delete stays ON: freed pages are zeroed, and WAL frames are checkpointed back and the
 * log removed when the last connection closes.
 *
 * PERF-16 runtime tuning (connection-scoped, re-applied on every open; no security pragma changes):
 * - cache_size = -16000: a 16 MB in-memory page cache (default ~2 MB). Every page read from disk
 *   in SQLCipher costs an AES-256 decrypt + HMAC check, so keeping more decrypted pages cached
 *   avoids repeated reads/decryption while scrolling chats or searching.
 * - temp_store = MEMORY: temporary b-trees (ORDER BY / GROUP BY / FTS5 scratch) stay in RAM and
 *   are never spilled to temporary files on flash storage.
 * - wal_autocheckpoint = 1000 pages (the default, made explicit): passive auto-checkpoint cadence.
 *   The idle/background TRUNCATE checkpoint lives in lib/db/db-maintenance.ts.
 */
export const SQLCIPHER_JOURNAL_MODE = "wal";

/** Page cache size in KiB (negative PRAGMA cache_size value = KiB). 16000 KiB = 16 MB. */
export const SQLCIPHER_CACHE_SIZE_KB = 16000;
/** Keep SQLite temporary tables / indices in RAM only. */
export const SQLCIPHER_TEMP_STORE = "MEMORY";
/** WAL pages that trigger SQLite's passive automatic checkpoint (SQLite default: 1000). */
export const SQLCIPHER_WAL_AUTOCHECKPOINT_PAGES = 1000;

export function sqlcipherPostKeyPragmas(busyTimeoutMs: number): readonly string[] {
  return [
    "PRAGMA foreign_keys = ON",
    "PRAGMA cipher_memory_security = ON",
    "PRAGMA secure_delete = ON",
    `PRAGMA busy_timeout = ${busyTimeoutMs}`,
    `PRAGMA cache_size = -${SQLCIPHER_CACHE_SIZE_KB}`,
    `PRAGMA temp_store = ${SQLCIPHER_TEMP_STORE}`,
    `PRAGMA wal_autocheckpoint = ${SQLCIPHER_WAL_AUTOCHECKPOINT_PAGES}`,
    `PRAGMA journal_mode = ${SQLCIPHER_JOURNAL_MODE.toUpperCase()}`,
  ] as const;
}

/** Read the journal mode from a `PRAGMA journal_mode` row (column name varies by driver). */
export function journalModeOf(row: unknown): string | null {
  if (!row || typeof row !== "object") return null;
  const r = row as Record<string, unknown>;
  const v = r.journal_mode ?? Object.values(r)[0];
  return typeof v === "string" ? v.toLowerCase() : null;
}
