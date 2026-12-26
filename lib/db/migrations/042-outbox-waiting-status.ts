/**
 * SEC-89: durable outbox status so group messages blocked during a
 * post-removal delivery-key rotation stay queued ("waiting_for_group_key")
 * across restarts and flush strictly sealed once the new key arrives,
 * plus durable cleared-key markers without altering the CHECK constraint
 * on sealed_sender_delivery_keys (kind IN ('peer', 'group')).
 */
export const MIGRATION_042_SQL = `
ALTER TABLE message_outbox ADD COLUMN status TEXT NOT NULL DEFAULT 'pending';
CREATE INDEX IF NOT EXISTS idx_message_outbox_waiting_group_key
  ON message_outbox (group_id, status, created_at)
  WHERE status = 'waiting_for_group_key' AND receipted_at IS NULL;
CREATE TABLE IF NOT EXISTS sealed_sender_group_key_cleared (
  group_id   TEXT PRIMARY KEY,
  cleared_at INTEGER NOT NULL
);
`;
