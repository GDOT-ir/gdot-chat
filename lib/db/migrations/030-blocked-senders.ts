/**
 * N4-13 / FEAT-07: Local blocked senders table stored inside SQLCipher.
 *
 * When a user blocks an unknown sender from a message request (or ChatRoom request mode),
 * we persist their normalized sender_key (preferring sender_user_id, falling back to
 * sender_device_id). InboundEnvelopeProcessor checks this table before decrypting,
 * quarantining, or creating a conversation, silently dropping and acknowledging envelopes
 * from blocked senders.
 */
export const MIGRATION_030_SQL = `
CREATE TABLE IF NOT EXISTS blocked_senders (
  sender_key TEXT PRIMARY KEY,
  sender_user_id TEXT,
  sender_username TEXT,
  sender_device_id TEXT,
  blocked_at_ms INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_blocked_senders_user
  ON blocked_senders(sender_user_id);

CREATE INDEX IF NOT EXISTS idx_blocked_senders_device
  ON blocked_senders(sender_device_id);
`;
