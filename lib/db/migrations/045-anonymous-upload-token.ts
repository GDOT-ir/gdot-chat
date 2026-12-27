/**
 * FEAT-48: Persist the scoped anonymous upload token on local_attachments while an
 * anonymous upload is in flight so interrupted uploads survive app restarts without
 * losing their token or failing as download_failed.
 *
 * Cleared immediately upon upload completion (or cancel/delete). Lives inside SQLCipher
 * so it is encrypted at rest and wiped automatically on sign-out / duress wipe.
 */
export const MIGRATION_045_SQL = `
ALTER TABLE local_attachments ADD COLUMN anonymous_upload_token TEXT;
`;
