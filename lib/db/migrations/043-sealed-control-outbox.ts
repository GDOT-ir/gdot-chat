/**
 * SEC-93 + SEC-95: Durable SQLCipher tables for:
 *  - sealed_control_outbox: sealed-only control payloads (contact-trust own-device
 *    cross-signatures, own-device control, removal co-sign, history transfer, and
 *    group SKDM distribution) waiting for a target device's delivery access key.
 *  - first_contact_consents: explicit per-conversation user consent allowing ONE
 *    identified first message (message request) to a contacts-only peer when no
 *    delivery key exists yet. Automatically revoked once any peer delivery key arrives.
 *
 * Rows live inside SQLCipher and are wiped automatically on sign-out / duress wipe.
 */
export const MIGRATION_043_SQL = `
CREATE TABLE IF NOT EXISTS sealed_control_outbox (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('contact_trust', 'group_skdm')),
  recipient_user_id TEXT NOT NULL,
  recipient_device_id TEXT NOT NULL,
  message_type INTEGER NOT NULL,
  ciphertext_base64 TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  next_retry_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_sealed_control_outbox_due
  ON sealed_control_outbox (next_retry_at, created_at);

CREATE INDEX IF NOT EXISTS idx_sealed_control_outbox_device
  ON sealed_control_outbox (recipient_device_id);

CREATE TABLE IF NOT EXISTS first_contact_consents (
  conversation_id TEXT PRIMARY KEY,
  peer_user_id TEXT NOT NULL,
  consented_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_first_contact_consents_peer
  ON first_contact_consents (peer_user_id);
`;
