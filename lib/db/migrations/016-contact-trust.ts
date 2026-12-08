/**
 * SQLCipher schema migration 016 — contact trust (Phase 1 step 9). Additive only.
 *
 *  - contact_trust:   which device-list version the user has acknowledged (strict mode lets only
 *                     devices up to it receive messages), when the cross-signature was made, a
 *                     MIK the server switched to (blocks sending until the user accepts it) and
 *                     whether the legacy per-device "verified" flag has been migrated.
 *  - identity_alerts: dedupe key, human detail, severity and source so alerts survive restarts.
 */
export const MIGRATION_016_SQL = `
ALTER TABLE contact_trust ADD COLUMN ack_version INTEGER NOT NULL DEFAULT 0;
ALTER TABLE contact_trust ADD COLUMN cross_signed_at INTEGER;
ALTER TABLE contact_trust ADD COLUMN mik_changed_to BLOB;
ALTER TABLE contact_trust ADD COLUMN legacy_checked INTEGER NOT NULL DEFAULT 0;
ALTER TABLE identity_alerts ADD COLUMN alert_key TEXT NOT NULL DEFAULT '';
ALTER TABLE identity_alerts ADD COLUMN detail TEXT NOT NULL DEFAULT '';
ALTER TABLE identity_alerts ADD COLUMN severity TEXT NOT NULL DEFAULT 'info';
ALTER TABLE identity_alerts ADD COLUMN source_json TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS idx_identity_alerts_kind_key ON identity_alerts(kind, alert_key);
`;
