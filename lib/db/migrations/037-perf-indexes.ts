/**
 * SQLCipher schema migration 037 — PERF-26, PERF-27, and Option 2 hot-query sweep indexes.
 *
 * Indexes added:
 *  - PERF-26: idx_messages_server_envelope_id (partial; only rows with a server envelope ID)
 *  - PERF-27: idx_local_group_members_user_active (user_id, left_at, group_id) for active-group lookup
 *  - Sweep:   idx_blocked_senders_user_lower & idx_blocked_senders_device_lower
 *             (expression indexes matching LOWER(...) in SqlBlockedSenderStore.isBlocked, run on every inbound envelope;
 *             no partial WHERE clause because SQLite's MULTI-INDEX OR planner ignores partial expression indexes)
 *  - Sweep:   idx_message_outbox_receipted (partial; speeds up purgeReceipted without indexing unreceipted rows)
 *  - Sweep:   idx_mesh_media_transfers_state (speeds up getStats active count & listMediaTransfers(state))
 */
export const MIGRATION_037_SQL = `
CREATE INDEX IF NOT EXISTS idx_messages_server_envelope_id
  ON messages (server_envelope_id) WHERE server_envelope_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_local_group_members_user_active
  ON local_group_members (user_id, left_at, group_id);

CREATE INDEX IF NOT EXISTS idx_blocked_senders_user_lower
  ON blocked_senders (LOWER(sender_user_id));

CREATE INDEX IF NOT EXISTS idx_blocked_senders_device_lower
  ON blocked_senders (LOWER(sender_device_id));

CREATE INDEX IF NOT EXISTS idx_message_outbox_receipted
  ON message_outbox (receipted_at) WHERE receipted_at IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_mesh_media_transfers_state
  ON mesh_media_transfers (state);
`;
