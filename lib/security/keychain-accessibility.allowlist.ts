/**
 * Ratchet allow-list for lib/security/keychain-accessibility.test.ts.
 *
 * Rules:
 *   - Every SecureStore.setItemAsync / setItem call not listed here MUST pass keychainAccessible set to
 *     WHEN_UNLOCKED_THIS_DEVICE_ONLY or WHEN_PASSCODE_SET_THIS_DEVICE_ONLY (or, strictly for the
 *     SEC-44 non-secret auth identifier writes listed in ALLOWED_AFTER_FIRST_UNLOCK_IDS,
 *     AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY).
 *   - Adding a new entry requires a tracker ID and a one-line reason.
 *   - Removing/fixing a violation requires removing its entry here; stale entries fail the test.
 *   - Entries use stable IDs: "<file>::<enclosingFunction>::<keyExpr>#<ordinal>" (no line numbers).
 *
 * Note: SEC-34 (lib/db/kek-manager.ts) and SEC-44 (lib/session/auth-store.ts,
 * lib/session/lock-prefs.ts) are fixed; legacy stores/auth-store.ts and providers/auth-provider.tsx
 * are retired/deleted by SEC-45.
 */
import type { KeychainAllowlistEntry } from "./keychain-accessibility";

export const KEYCHAIN_ACCESSIBILITY_ALLOWLIST: Readonly<Record<string, KeychainAllowlistEntry>> = Object.freeze({});

/** Strict per-tracker-ID ratchet caps. Adding entries fails; removing entries requires lowering the cap. */
export const KEYCHAIN_ACCESSIBILITY_ALLOWLIST_CAPS: Readonly<Record<string, number>> = Object.freeze({});
