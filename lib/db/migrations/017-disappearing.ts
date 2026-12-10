/**
 * SQLCipher schema migration 017 — disappearing messages (Phase 2 round 6). Additive only.
 *
 *  - disappearing_timers:     per-conversation timer (1:1 conversation id or group id), with the
 *                             rev counter and the device that made the change (tie-break).
 *  - message_expiry:          messages that will disappear: when (expires_at_ms) and, for incoming
 *                             ones, when they were first displayed. Removed with the message.
 *  - disappeared_tombstones:  ids of messages that already disappeared, kept until the server's
 *                             envelope TTL has passed so a re-delivery never brings one back.
 */
export const MIGRATION_017_SQL = `
CREATE TABLE IF NOT EXISTS disappearing_timers (
    conversation_id  TEXT PRIMARY KEY,
    ttl_sec          INTEGER NOT NULL,
    rev              INTEGER NOT NULL,
    rev_device       TEXT NOT NULL,
    updated_at       INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS message_expiry (
    message_id       TEXT PRIMARY KEY,
    conversation_id  TEXT NOT NULL,
    is_group         INTEGER NOT NULL DEFAULT 0,
    direction        TEXT NOT NULL,
    ttl_sec          INTEGER NOT NULL,
    expires_at_ms    INTEGER NOT NULL,
    displayed_at_ms  INTEGER
);
CREATE INDEX IF NOT EXISTS idx_message_expiry_due ON message_expiry (expires_at_ms);
CREATE INDEX IF NOT EXISTS idx_message_expiry_conversation ON message_expiry (conversation_id);
CREATE TABLE IF NOT EXISTS disappeared_tombstones (
    tomb_key         TEXT PRIMARY KEY,
    expires_at       INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_disappeared_tombstones_expires ON disappeared_tombstones (expires_at);
`;
