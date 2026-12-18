/**
 * Round 8 (Phase 8b): Phone-to-Phone Mesh Fallback storage tables:
 *  - mesh_relay_queue: store-and-forward queue for own outgoing and relayed envelopes
 *  - mesh_seen_envelopes: deduplication table preventing gossip loops
 *  - mesh_media_transfers: resumable unlimited-size streamed media transfer state
 *  - mesh_settings: persisted MeshSettings (OFF by default, auto_fallback mode)
 *  - messages.delivery_transport: 'server' (default) | 'mesh' for delivery badge parity
 */
export const MIGRATION_027_SQL = `
CREATE TABLE IF NOT EXISTS mesh_relay_queue (
  envelope_id TEXT PRIMARY KEY,
  is_own INTEGER NOT NULL DEFAULT 0,
  is_media INTEGER NOT NULL DEFAULT 0,
  byte_size INTEGER NOT NULL,
  hop_count INTEGER NOT NULL DEFAULT 0,
  max_hops INTEGER NOT NULL DEFAULT 4,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  envelope_blob BLOB NOT NULL,
  status TEXT NOT NULL DEFAULT 'queued'
);

CREATE INDEX IF NOT EXISTS idx_mesh_relay_queue_expires
  ON mesh_relay_queue(expires_at);

CREATE INDEX IF NOT EXISTS idx_mesh_relay_queue_fifo
  ON mesh_relay_queue(is_own, is_media, created_at);

CREATE TABLE IF NOT EXISTS mesh_seen_envelopes (
  envelope_id TEXT PRIMARY KEY,
  seen_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_mesh_seen_envelopes_expires
  ON mesh_seen_envelopes(expires_at);

CREATE TABLE IF NOT EXISTS mesh_media_transfers (
  transfer_id TEXT PRIMARY KEY,
  direction TEXT NOT NULL,
  peer_id TEXT NOT NULL,
  file_path TEXT NOT NULL,
  file_sha256 TEXT NOT NULL,
  total_bytes INTEGER NOT NULL,
  chunk_size INTEGER NOT NULL,
  total_chunks INTEGER NOT NULL,
  acked_bitmap TEXT NOT NULL DEFAULT '',
  active_transport TEXT NOT NULL DEFAULT 'lan',
  state TEXT NOT NULL DEFAULT 'pending',
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS mesh_settings (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  settings_json TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

ALTER TABLE messages ADD COLUMN delivery_transport TEXT DEFAULT 'server';
`;

