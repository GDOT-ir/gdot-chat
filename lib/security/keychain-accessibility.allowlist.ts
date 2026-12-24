/**
 * Ratchet allow-list for lib/security/keychain-accessibility.test.ts.
 *
 * Rules:
 *   - Every SecureStore.setItemAsync / setItem call not listed here MUST pass keychainAccessible set to
 *     WHEN_UNLOCKED_THIS_DEVICE_ONLY or WHEN_PASSCODE_SET_THIS_DEVICE_ONLY.
 *   - Adding a new entry requires a tracker ID and a one-line reason.
 *   - Removing/fixing a violation requires removing its entry here; stale entries fail the test.
 *   - Entries use stable IDs: "<file>::<enclosingFunction>::<keyExpr>#<ordinal>" (no line numbers).
 *
 * Note: SEC-34 (all 32 writes in lib/db/kek-manager.ts) is fixed via lib/db/kek/secure-storage.ts.
 */
import type { KeychainAllowlistEntry } from "./keychain-accessibility";

export const KEYCHAIN_ACCESSIBILITY_ALLOWLIST: Readonly<Record<string, KeychainAllowlistEntry>> = Object.freeze({
  // Pre-existing calls outside kek-manager.ts discovered during guard setup.
  "lib/session/auth-store.ts::AuthStore.setTokens::USER_ID_KEY#0": {
    trackerId: "SEC-44",
    reason: "AuthStore persists userId without keychainAccessible (*_THIS_DEVICE_ONLY).",
  },
  "lib/session/auth-store.ts::AuthStore.setTokens::DEVICE_ID_KEY#0": {
    trackerId: "SEC-44",
    reason: "AuthStore persists deviceId without keychainAccessible (*_THIS_DEVICE_ONLY).",
  },
  "lib/session/lock-prefs.ts::saveLockPrefs::SECURE_STORE_LOCK_PREFS_KEY#0": {
    trackerId: "SEC-44",
    reason: "Auto-lock/privacy prefs write omits keychainAccessible (*_THIS_DEVICE_ONLY).",
  },
  "stores/auth-store.ts::saveAuthJson::AUTH_KEY#0": {
    trackerId: "SEC-44",
    reason: "Legacy profile auth store write omits keychainAccessible (*_THIS_DEVICE_ONLY).",
  },
  "providers/auth-provider.tsx::saveAuthJson::AUTH_KEY#0": {
    trackerId: "SEC-44",
    reason: "Unused legacy providers/auth-provider.tsx write omits keychainAccessible (*_THIS_DEVICE_ONLY).",
  },
});

/** Strict per-tracker-ID ratchet caps. Adding entries fails; removing entries requires lowering the cap. */
export const KEYCHAIN_ACCESSIBILITY_ALLOWLIST_CAPS: Readonly<Record<string, number>> = Object.freeze({
  "SEC-44": 5,
});
