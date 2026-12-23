/**
 * PERF-10 follow-up: federated media download routing.
 *  - local_attachments.server_domain: NULL = stored on our own home server; otherwise the
 *    normalized domain of the remote server that hosts the encrypted blob.
 *  - local_attachments.download_token: capability token (X-Gdot-Download-Token) carried inside the
 *    E2EE media descriptor, used by our home server to proxy-fetch the blob over S2S.
 * Both are additive and nullable, so existing rows and older descriptors keep working unchanged.
 */
export const MIGRATION_033_SQL = `
ALTER TABLE local_attachments ADD COLUMN server_domain TEXT;
ALTER TABLE local_attachments ADD COLUMN download_token TEXT;
`;
