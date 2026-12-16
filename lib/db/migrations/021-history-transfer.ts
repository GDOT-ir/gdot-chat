/**
 * SQLCipher schema migration 021 — Phase 3 round 1b, chat-history transfer to another own device.
 *
 * history_transfers: one row per transfer this phone takes part in (as sender or receiver) while
 * it runs: its state, the transfer root key (only ever inside this encrypted database; wiped when
 * the transfer ends), the resume cursor and the segments already confirmed.
 * history_import_items: rows an import created on the receiving phone, so a cancel can remove
 * exactly those again. Both tables are emptied when a transfer finishes or is cancelled.
 */
export const MIGRATION_021_SQL = `
CREATE TABLE IF NOT EXISTS history_transfers (
  transfer_id TEXT PRIMARY KEY,
  role TEXT NOT NULL,
  peer_device_id TEXT NOT NULL,
  state TEXT NOT NULL,
  media_mode TEXT NOT NULL,
  root_key BLOB,
  transcript BLOB,
  list_version INTEGER NOT NULL DEFAULT 0,
  next_seg INTEGER NOT NULL DEFAULT 0,
  cursor_json TEXT,
  acked_json TEXT NOT NULL DEFAULT '[]',
  pending_json TEXT NOT NULL DEFAULT '[]',
  stats_json TEXT NOT NULL DEFAULT '{}',
  error TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS history_import_items (
  transfer_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  item_id TEXT NOT NULL,
  extra TEXT,
  PRIMARY KEY (transfer_id, kind, item_id)
);
`;
