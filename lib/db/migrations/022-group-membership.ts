/**
 * SQLCipher schema migration 022 — signed group membership (Phase 3 round 2).
 *
 * New tables only (CREATE … IF NOT EXISTS), so the migration is safe to re-run and leaves
 * local_groups / local_group_members untouched:
 *  - group_membership_ops: every membership statement this phone verified, per group and epoch
 *    (exact body + signature, so the chain can be re-checked and a rollback / fork detected).
 *  - group_membership_state: highest verified epoch per group and whether a signed genesis exists.
 *  - group_member_auth: per member, whether the signed chain admitted them ('member'), the server
 *    listed them without a signature ('quarantine'), or they predate signing ('legacy'); the
 *    strict-mode review state; admission / removal epochs and the pinned master identity key.
 * Existing rows need no backfill: a missing group_member_auth row reads as 'legacy'.
 */
export const MIGRATION_022_SQL = `
CREATE TABLE IF NOT EXISTS group_membership_ops (
  group_id TEXT NOT NULL,
  epoch INTEGER NOT NULL,
  body BLOB NOT NULL,
  signature BLOB NOT NULL,
  signer_user_id TEXT NOT NULL,
  signer_device_id TEXT NOT NULL,
  applied_at INTEGER NOT NULL,
  PRIMARY KEY (group_id, epoch)
);
CREATE TABLE IF NOT EXISTS group_membership_state (
  group_id TEXT PRIMARY KEY,
  epoch INTEGER NOT NULL DEFAULT 0,
  confirmed INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS group_member_auth (
  group_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  auth_state TEXT NOT NULL DEFAULT 'legacy',
  review_state TEXT NOT NULL DEFAULT 'legacy',
  joined_epoch INTEGER,
  left_epoch INTEGER,
  pinned_mik BLOB,
  PRIMARY KEY (group_id, user_id)
);
`;
