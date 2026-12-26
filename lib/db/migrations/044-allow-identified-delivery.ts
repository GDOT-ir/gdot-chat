/**
 * FEAT-46 (Option A): Explicit per-conversation opt-in allowing identified (non-sealed)
 * delivery ONLY when a peer's device advertises sealedSenderSupported = false.
 *
 * Defaults to 0 (false = strict sealed-only). Lives inside SQLCipher so it is wiped
 * automatically on sign-out / duress wipe.
 */
export const MIGRATION_044_SQL = `
ALTER TABLE conversations ADD COLUMN allow_identified_delivery INTEGER NOT NULL DEFAULT 0;
`;
