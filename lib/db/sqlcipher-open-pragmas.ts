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
 */
export const SQLCIPHER_JOURNAL_MODE = "wal";

export function sqlcipherPostKeyPragmas(busyTimeoutMs: number): readonly string[] {
  return [
    "PRAGMA foreign_keys = ON",
    "PRAGMA cipher_memory_security = ON",
    "PRAGMA secure_delete = ON",
    `PRAGMA busy_timeout = ${busyTimeoutMs}`,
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
