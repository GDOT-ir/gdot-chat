/**
 * SQLCipher schema migration 046 — Encrypted profile photos, shared display names,
 * audience settings, and per-recipient key-share tracking.
 *
 * All profile keys, visibility settings, previews, and shared names live inside SQLCipher
 * so they are unreadable while the app is locked and wiped automatically on sign-out or
 * emergency erase PIN.
 */
export const MIGRATION_046_SQL = `
CREATE TABLE IF NOT EXISTS own_profile_photo (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  visibility TEXT NOT NULL DEFAULT 'chats_and_groups'
    CHECK (visibility IN ('nobody','chats','chats_and_groups','chats_groups_requests')),
  share_name INTEGER NOT NULL DEFAULT 0,
  profile_key BLOB,
  version_id TEXT,
  blob_id TEXT,
  blob_sha256 BLOB,
  blob_size INTEGER,
  server_domain TEXT,
  download_token TEXT,
  rev INTEGER NOT NULL DEFAULT 0,
  author_device_id TEXT,
  cipher_path TEXT,
  preview BLOB,
  pending_upload INTEGER NOT NULL DEFAULT 0,
  pending_rotation INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS peer_profile_photos (
  user_id TEXT PRIMARY KEY,
  profile_key BLOB,
  version_id TEXT,
  blob_id TEXT,
  rev INTEGER NOT NULL,
  sender_device_id TEXT,
  server_domain TEXT,
  download_token TEXT,
  blob_sha256 BLOB,
  blob_size INTEGER,
  cipher_path TEXT,
  preview BLOB,
  display_name TEXT,
  state TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_peer_profile_photos_state
  ON peer_profile_photos (state);

CREATE TABLE IF NOT EXISTS profile_key_shares (
  target_kind TEXT NOT NULL CHECK (target_kind IN ('user', 'own_device')),
  target_id TEXT NOT NULL,
  rev INTEGER NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('pending', 'sent', 'revoke_pending')),
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (target_kind, target_id)
);
`;
