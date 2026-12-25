/**
 * FEAT-26: Opaque, single-use local notification route tokens stored inside SQLCipher.
 *
 * Notifications carry ONLY a random 128-bit base64url token. The mapping to the target screen
 * (1:1 conversation, group, devices, link-approve, message-requests, or chats) lives exclusively
 * in this encrypted table. Rows are deleted on first tap (single-use), on expiry (~7 days), on
 * sign-out / account switch, and on duress wipe.
 */
export const MIGRATION_034_SQL = `
CREATE TABLE IF NOT EXISTS notification_route_tokens (
  token TEXT PRIMARY KEY,
  route_json TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_notification_route_tokens_expires_at
  ON notification_route_tokens(expires_at);
`;
