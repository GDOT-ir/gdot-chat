/**
 * SQLCipher schema migration 040 — SEC-71 + E2EE member_profile names.
 *
 * Adds local E2EE group title columns on local_groups and username provenance
 * columns on local_group_members, and wipes any legacy plaintext
 * local_groups.encrypted_metadata (unreleased app, no backward compatibility).
 */
export const MIGRATION_040_SQL = `
ALTER TABLE local_groups ADD COLUMN title TEXT;
ALTER TABLE local_groups ADD COLUMN title_updated_at INTEGER;
ALTER TABLE local_groups ADD COLUMN title_actor_user_id TEXT;
ALTER TABLE local_group_members ADD COLUMN username_source TEXT NOT NULL DEFAULT 'placeholder';
ALTER TABLE local_group_members ADD COLUMN username_updated_at INTEGER;
UPDATE local_groups SET encrypted_metadata = NULL;
`;
