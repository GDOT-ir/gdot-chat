/**
 * SQLCipher schema migration 019 — own-device sync (Phase 3 round 1). Additive only.
 *
 *  - message_reads:     which incoming messages were read on this account (here or on another of
 *                       our devices, via sync_read) and when. The unread badge is the number of
 *                       incoming rows without one. Every incoming message that already exists is
 *                       treated as read (and every badge reset), so the upgrade starts clean.
 *  - read_sync_outbox:  read notices waiting to go to our other devices (batched, padded, sent
 *                       after a random delay; survives lock / restart / offline).
 *  - own_sync_parked:   a read notice or a contact's receipt that arrived before its message
 *                       (applied when the message lands; expires after 8 days).
 */
export const MIGRATION_019_SQL = `
CREATE TABLE IF NOT EXISTS message_reads (
    message_id       TEXT PRIMARY KEY,
    conversation_id  TEXT NOT NULL,
    read_at_ms       INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_message_reads_conversation ON message_reads (conversation_id);
INSERT OR IGNORE INTO message_reads (message_id, conversation_id, read_at_ms)
  SELECT id, conversation_id, created_at FROM messages WHERE direction = 'incoming';
UPDATE conversations SET unread_count = 0;
CREATE TABLE IF NOT EXISTS read_sync_outbox (
    id               TEXT PRIMARY KEY,
    items_json       TEXT NOT NULL,
    created_at       INTEGER NOT NULL,
    next_attempt_at  INTEGER NOT NULL,
    attempts         INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_read_sync_outbox_due ON read_sync_outbox (next_attempt_at);
CREATE TABLE IF NOT EXISTS own_sync_parked (
    park_key         TEXT PRIMARY KEY,
    kind             TEXT NOT NULL,
    data_json        TEXT NOT NULL,
    expires_at       INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_own_sync_parked_expires ON own_sync_parked (expires_at);
`;
