/**
 * SQLCipher schema migration 014 — Sender Keys v2 (SEC-05).
 *
 * v1 sender keys authenticated group messages with an HMAC key shared by every
 * member, so any member could forge messages as any other member. v2 adds a
 * per-sender-key Curve25519 signing key pair (private half stays on the owning
 * device, public half is distributed).
 *
 * Upgrade policy: every v1 state is deleted (own + peers) together with any
 * buffered v1 group ciphertext. Own keys are re-created as v2 on the next send
 * or the start-up catch-up (which also redistributes them and re-requests
 * peers' keys). v1 traffic received after this point is dropped.
 */
export const MIGRATION_014_SQL = `
DELETE FROM sender_key_states;
DELETE FROM group_message_buffer;
ALTER TABLE sender_key_states ADD COLUMN signing_public_key BLOB;
ALTER TABLE sender_key_states ADD COLUMN signing_private_key BLOB;
`;
