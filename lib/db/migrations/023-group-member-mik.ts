/**
 * SQLCipher schema migration 023 — group member identity-key check (Phase 3 round 2b).
 *
 * New side table only (CREATE … IF NOT EXISTS), safe to re-run:
 *  - group_member_mik: per group member, whether the member's current verified master identity
 *    key differs from the key the signed membership chain pinned (mismatch = 1 → no sender key
 *    until the user accepts the new safety number), and the key the user explicitly accepted for
 *    them (accepted_mik). A missing row reads as "no mismatch, nothing accepted".
 */
export const MIGRATION_023_SQL = `
CREATE TABLE IF NOT EXISTS group_member_mik (
  group_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  accepted_mik BLOB,
  mismatch INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (group_id, user_id)
);
`;
