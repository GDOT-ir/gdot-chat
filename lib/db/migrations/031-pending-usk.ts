/**
 * P2-09: Write-ahead pending USK staging table stored inside SQLCipher.
 *
 * Before a MIK-signed USK rotation (device removal with recovery code or standalone USK rotation)
 * is submitted to the server, the hardware-wrapped new USK seed is staged here without touching
 * the active `own_identity` row. If the app crashes or the response is lost after the server
 * commits the new list, the next verified sync matches `usk_public` against the server's latest
 * list and automatically promotes the staged key instead of leaving every device stale.
 */
export const MIGRATION_031_SQL = `
CREATE TABLE IF NOT EXISTS pending_usk (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  usk_public BLOB NOT NULL,
  usk_private_wrapped BLOB NOT NULL,
  list_version INTEGER NOT NULL
);
`;
