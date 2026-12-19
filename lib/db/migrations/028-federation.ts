/**
 * Round 9: Server-to-Server Federation local schema additions.
 *  - conversations.peer_server_domain: NULL = local home server, non-null = remote peer domain
 *  - federated_server_trust: anti-downgrade pinned remote server keys & KT witness quorum
 *  - local_groups.home_server_domain: NULL = local home server, non-null = group home server domain
 *  - local_group_members.server_domain: NULL = local home server, non-null = member home server domain
 */
export const MIGRATION_028_SQL = `
ALTER TABLE conversations ADD COLUMN peer_server_domain TEXT;

CREATE TABLE IF NOT EXISTS federated_server_trust (
  server_domain TEXT PRIMARY KEY,
  server_id TEXT NOT NULL,
  federation_public_key TEXT NOT NULL,
  kt_public_key TEXT NOT NULL,
  sender_cert_public_key TEXT,
  libsignal_trust_root_public_key TEXT,
  kt_witness_quorum INTEGER NOT NULL DEFAULT 0,
  pinned_at INTEGER NOT NULL,
  last_verified_at INTEGER NOT NULL
);

ALTER TABLE local_groups ADD COLUMN home_server_domain TEXT;

ALTER TABLE local_group_members ADD COLUMN server_domain TEXT;
`;
