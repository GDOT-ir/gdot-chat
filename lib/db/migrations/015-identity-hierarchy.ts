/**
 * SQLCipher schema migration 015 — Phase 1 identity hierarchy (plan step 7). Additive only.
 *
 *  - own_identity:    this phone's place in its account: MIK / USK public keys, the USK private
 *                     key wrapped by the device-bound hardware key, DSK alias + hardware level.
 *                     The MIK itself is never stored (derived from the recovery code on demand).
 *  - device_lists:    verified signed device lists (own account and contacts), one row per version.
 *  - kt_heads:        Key Transparency signed tree heads this phone has accepted (step 9).
 *  - contact_trust:   pinned MIK per contact + optional cross-signature / strict mode (step 9).
 *  - identity_alerts: persisted identity alerts (new device, MIK change, KT problems).
 */
export const MIGRATION_015_SQL = `
CREATE TABLE IF NOT EXISTS own_identity (
  user_id TEXT PRIMARY KEY NOT NULL,
  device_id TEXT NOT NULL,
  account_id TEXT NOT NULL,
  mik_public BLOB NOT NULL,
  usk_public BLOB NOT NULL,
  usk_private_wrapped BLOB NOT NULL,
  dsk_alias TEXT NOT NULL,
  dsk_public BLOB NOT NULL,
  hw_level TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS device_lists (
  user_id TEXT NOT NULL,
  version INTEGER NOT NULL,
  list_hash BLOB NOT NULL,
  body BLOB NOT NULL,
  signer_kind TEXT NOT NULL,
  signer_json TEXT NOT NULL,
  sigs BLOB NOT NULL,
  verified_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, version)
);
CREATE TABLE IF NOT EXISTS kt_heads (
  tree_size INTEGER PRIMARY KEY NOT NULL,
  root BLOB NOT NULL,
  issued_at INTEGER NOT NULL,
  sig BLOB NOT NULL
);
CREATE TABLE IF NOT EXISTS contact_trust (
  user_id TEXT PRIMARY KEY NOT NULL,
  mik_public BLOB NOT NULL,
  pinned_at INTEGER NOT NULL,
  cross_signed_sig BLOB,
  strict INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS identity_alerts (
  id TEXT PRIMARY KEY NOT NULL,
  user_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  version INTEGER,
  created_at INTEGER NOT NULL,
  seen_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_identity_alerts_user ON identity_alerts(user_id, created_at);
`;
