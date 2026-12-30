/**
 * SQLCipher schema migration 047 — Separate PIR online status keys, slot indices,
 * and per-recipient key-share tracking.
 *
 * Stored inside SQLCipher so status keys and peer slot indices are unreadable while
 * the app is locked and wiped automatically on sign-out or emergency erase PIN.
 */
export const MIGRATION_047_SQL = `
CREATE TABLE IF NOT EXISTS own_pir_status (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  status_key BLOB,
  status_slot_index INTEGER,
  status_rev INTEGER NOT NULL DEFAULT 0,
  author_device_id TEXT,
  status_server_domain TEXT,
  pending_rotation INTEGER NOT NULL DEFAULT 0,
  pending_slot_delete INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS peer_pir_status (
  user_id TEXT PRIMARY KEY,
  status_key BLOB NOT NULL,
  status_slot_index INTEGER NOT NULL,
  status_rev INTEGER NOT NULL,
  sender_device_id TEXT,
  status_server_domain TEXT,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS pir_status_shares (
  target_kind TEXT NOT NULL CHECK (target_kind IN ('user', 'own_device')),
  target_id TEXT NOT NULL,
  status_rev INTEGER NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('pending', 'sent', 'revoke_pending')),
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (target_kind, target_id)
);
`;
