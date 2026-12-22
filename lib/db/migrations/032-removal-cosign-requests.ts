/**
 * P2-13: Persisted incoming two-device removal co-sign requests stored inside SQLCipher.
 *
 * Incoming requests arrive end-to-end encrypted over the own-device Signal channel. Persisting
 * verified requests here prevents losing them when the app locks or restarts before the user
 * opens Devices to approve or dismiss them. Rows expire automatically after REMOVAL_REQUEST_TTL_MS
 * (matching the server's MaxIssuedAtSkewSeconds freshness window) and are deleted on approve,
 * dismiss, or destructive sign-out.
 */
export const MIGRATION_032_SQL = `
CREATE TABLE IF NOT EXISTS removal_cosign_requests (
  request_id TEXT PRIMARY KEY,
  target_device_id TEXT NOT NULL,
  first_device_id TEXT NOT NULL,
  request_json TEXT NOT NULL,
  received_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_removal_cosign_received_at
  ON removal_cosign_requests(received_at);
`;
