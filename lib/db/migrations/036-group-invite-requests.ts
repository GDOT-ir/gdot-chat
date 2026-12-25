/**
 * FEAT-29 Option 3: Group invite requests and "Who can add me to groups" policy.
 *
 * Existing groups default to 'accepted' so upgrades never move established groups into Requests.
 * Newly discovered groups added by someone the user has not accepted (same notion as 1:1 message
 * requests: an existing 1:1 conversation) are stored with invite_state = 'pending' and
 * invited_by_user_id set to the adder (signed membership op signerUserId, falling back to creator).
 */
export const MIGRATION_036_SQL = `
ALTER TABLE local_groups ADD COLUMN invite_state TEXT NOT NULL DEFAULT 'accepted';
ALTER TABLE local_groups ADD COLUMN invited_by_user_id TEXT;
`;
