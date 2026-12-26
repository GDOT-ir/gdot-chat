/**
 * SQLCipher schema migration 039 — SEC-69 (Option 1).
 *
 * Moves sender-key share progress (which previously lived in plaintext AsyncStorage
 * under gdot.sk.share.*) into the encrypted per-account SQLCipher database so
 * userId|deviceId pairs are encrypted at rest and wiped automatically with the DB
 * on sign-out, profile wipe, and duress.
 */
export const MIGRATION_039_SQL = `
CREATE TABLE IF NOT EXISTS sender_key_share_log (
  local_device_id TEXT NOT NULL,
  group_id TEXT NOT NULL,
  key_id INTEGER,
  shared_refs_json TEXT NOT NULL DEFAULT '[]',
  requested_at_json TEXT NOT NULL DEFAULT '{}',
  PRIMARY KEY (local_device_id, group_id)
);
`;
