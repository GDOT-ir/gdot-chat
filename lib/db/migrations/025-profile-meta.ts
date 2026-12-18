/**
 * SQLCipher schema migration 025 — Phase 3 round 4, server profiles.
 *
 * profile_meta (one row) binds this database to the server profile that created it and to that
 * server's stable id (GET /v1/server/info). If the profile's server ever answers with another id,
 * the app refuses to use the database with it (SERVER_CHANGED) instead of mixing two servers'
 * data. New table only (CREATE … IF NOT EXISTS), safe to re-run.
 */
export const MIGRATION_025_SQL = `
CREATE TABLE IF NOT EXISTS profile_meta (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  profile_id TEXT NOT NULL,
  server_id TEXT,
  bound_at INTEGER NOT NULL
);
`;
