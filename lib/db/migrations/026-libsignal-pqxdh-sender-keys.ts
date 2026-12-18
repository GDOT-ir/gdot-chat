/**
 * Round 7 (Phase 7b — Option 3): Official native libsignal (0.109.3) storage tables:
 *  - crypto_kyber_prekeys + kyber_upload_state: Kyber-1024 PQXDH prekeys (last-resort + one-time)
 *  - libsignal_sender_keys + libsignal_group_distributions: libsignal Group Sender Keys + per-group UUID distributionId
 *  - libsignal_migration_state: one-time 0.4.0 cutover state & dismissible upgrade notice
 */
export const MIGRATION_026_SQL = `
CREATE TABLE IF NOT EXISTS crypto_kyber_prekeys (
  key_id INTEGER PRIMARY KEY,
  is_last_resort INTEGER NOT NULL DEFAULT 0,
  record BLOB NOT NULL,
  public_key BLOB NOT NULL,
  signature BLOB NOT NULL,
  used INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS kyber_upload_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  next_key_id INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS libsignal_sender_keys (
  sender_name TEXT NOT NULL,
  sender_device_id INTEGER NOT NULL,
  distribution_id TEXT NOT NULL,
  record BLOB NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (sender_name, sender_device_id, distribution_id)
);

CREATE TABLE IF NOT EXISTS libsignal_group_distributions (
  group_id TEXT PRIMARY KEY,
  distribution_id TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS libsignal_migration_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  cutover_version TEXT NOT NULL,
  sessions_cleared_at INTEGER NOT NULL,
  notice_dismissed_at INTEGER
);
`;
