/**
 * SEC-32: Store sealed-sender state (own delivery access key, policy, and per-peer / per-group
 * delivery access keys) inside SQLCipher instead of plaintext AsyncStorage.
 *
 * Rows are deleted automatically when the SQLCipher database is deleted on sign-out / account
 * switch (destructiveSignOut) and duress wipe.
 *
 * Tables:
 *  - sealed_sender_state (singleton id = 1): own delivery key, policy, legacy migration marker.
 *  - sealed_sender_delivery_keys (PK kind, target_id): peer and group delivery access keys.
 */
export const MIGRATION_035_SQL = `
CREATE TABLE IF NOT EXISTS sealed_sender_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  own_delivery_key TEXT,
  policy TEXT NOT NULL DEFAULT 'contacts' CHECK (policy IN ('contacts', 'anyone')),
  legacy_migrated_at INTEGER,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS sealed_sender_delivery_keys (
  kind TEXT NOT NULL CHECK (kind IN ('peer', 'group')),
  target_id TEXT NOT NULL,
  key_base64 TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (kind, target_id)
);
`;
