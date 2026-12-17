/**
 * SQLCipher schema migration 024 — Phase 3 round 3, encrypted backup file.
 *
 * New tables only (CREATE … IF NOT EXISTS), safe to re-run:
 *  - backup_state (one row): when the last backup was made, wrong-passphrase attempts and the
 *    running restore (its id and phase) so an interrupted restore is rolled back on next start.
 *  - backup_restore_items: every row a restore created or changed, so it can be undone exactly
 *    (all or nothing). Emptied when a restore finishes or is rolled back.
 */
export const MIGRATION_024_SQL = `
CREATE TABLE IF NOT EXISTS backup_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  last_backup_at INTEGER,
  last_backup_bytes INTEGER,
  failed_attempts INTEGER NOT NULL DEFAULT 0,
  last_failed_at INTEGER,
  restore_id TEXT,
  restore_phase TEXT,
  restore_started_at INTEGER
);
CREATE TABLE IF NOT EXISTS backup_restore_items (
  restore_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  kind TEXT NOT NULL,
  item_id TEXT NOT NULL,
  extra TEXT,
  PRIMARY KEY (restore_id, seq)
);
`;
