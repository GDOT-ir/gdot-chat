/**
 * Ratchet allow-list for lib/security/keychain-accessibility.test.ts.
 *
 * Rules:
 *   - Every SecureStore.setItemAsync call not listed here MUST pass keychainAccessible set to
 *     WHEN_UNLOCKED_THIS_DEVICE_ONLY or WHEN_PASSCODE_SET_THIS_DEVICE_ONLY.
 *   - Adding a new entry requires a tracker ID and a one-line reason.
 *   - Removing/fixing a violation requires removing its entry here; stale entries fail the test.
 *   - Entries use stable IDs: "<file>::<enclosingFunction>::<keyExpr>#<ordinal>" (no line numbers).
 */
import type { KeychainAllowlistEntry } from "./keychain-accessibility";

export const KEYCHAIN_ACCESSIBILITY_ALLOWLIST: Readonly<Record<string, KeychainAllowlistEntry>> = Object.freeze({
  // SEC-34: 32 calls in lib/db/kek-manager.ts omit keychainAccessible (defaults allow iCloud backup/sync on iOS).
  "lib/db/kek-manager.ts::KekManager.getLockMode::SECURE_STORE_KEK_MODE_KEY#0": {
    trackerId: "SEC-34",
    reason: "Pre-existing SecureStore write omits keychainAccessible (*_THIS_DEVICE_ONLY).",
  },
  "lib/db/kek-manager.ts::KekManager.writeEnvelope::SECURE_STORE_LOCAL_KEY_ENVELOPE_KEY#0": {
    trackerId: "SEC-34",
    reason: "Pre-existing local key envelope write omits keychainAccessible (*_THIS_DEVICE_ONLY).",
  },
  "lib/db/kek-manager.ts::KekManager.writeDuress::SECURE_STORE_DURESS_KEY#0": {
    trackerId: "SEC-34",
    reason: "Pre-existing duress record write omits keychainAccessible (*_THIS_DEVICE_ONLY).",
  },
  "lib/db/kek-manager.ts::KekManager.resetLockout::SECURE_STORE_PIN_LOCKOUT_KEY#0": {
    trackerId: "SEC-34",
    reason: "Pre-existing PIN lockout counter write omits keychainAccessible (*_THIS_DEVICE_ONLY).",
  },
  "lib/db/kek-manager.ts::KekManager.writeVaultBiometricCopy::SECURE_STORE_KEK_PRESENT_KEY#0": {
    trackerId: "SEC-34",
    reason: "Pre-existing biometric presence flag write omits keychainAccessible (*_THIS_DEVICE_ONLY).",
  },
  "lib/db/kek-manager.ts::KekManager.writeVaultBiometricCopy::SECURE_STORE_KEK_BIO_FORMAT_KEY#0": {
    trackerId: "SEC-34",
    reason: "Pre-existing biometric format flag write omits keychainAccessible (*_THIS_DEVICE_ONLY).",
  },
  "lib/db/kek-manager.ts::KekManager.renewVaultBiometricCopy::SECURE_STORE_KEK_MODE_KEY#0": {
    trackerId: "SEC-34",
    reason: "Pre-existing lock mode write omits keychainAccessible (*_THIS_DEVICE_ONLY).",
  },
  "lib/db/kek-manager.ts::KekManager.writeBiometricCopy::SECURE_STORE_KEK_PRESENT_KEY#0": {
    trackerId: "SEC-34",
    reason: "Pre-existing biometric presence flag write omits keychainAccessible (*_THIS_DEVICE_ONLY).",
  },
  "lib/db/kek-manager.ts::KekManager.writeBiometricCopy::SECURE_STORE_KEK_BIO_FORMAT_KEY#0": {
    trackerId: "SEC-34",
    reason: "Pre-existing biometric format flag write omits keychainAccessible (*_THIS_DEVICE_ONLY).",
  },
  "lib/db/kek-manager.ts::KekManager.writeBiometricCopy::SECURE_STORE_KEK_KEY#0": {
    trackerId: "SEC-34",
    reason: "Pre-existing legacy biometric copy passes requireAuthentication but omits keychainAccessible.",
  },
  "lib/db/kek-manager.ts::KekManager.writeBiometricCopy::SECURE_STORE_KEK_PRESENT_KEY#1": {
    trackerId: "SEC-34",
    reason: "Pre-existing biometric presence flag write omits keychainAccessible (*_THIS_DEVICE_ONLY).",
  },
  "lib/db/kek-manager.ts::KekManager.writeBiometricCopy::SECURE_STORE_KEK_BIO_FORMAT_KEY#1": {
    trackerId: "SEC-34",
    reason: "Pre-existing biometric format flag write omits keychainAccessible (*_THIS_DEVICE_ONLY).",
  },
  "lib/db/kek-manager.ts::KekManager.fallBackToPinOnly::SECURE_STORE_KEK_MODE_KEY#0": {
    trackerId: "SEC-34",
    reason: "Pre-existing lock mode fallback write omits keychainAccessible (*_THIS_DEVICE_ONLY).",
  },
  "lib/db/kek-manager.ts::KekManager.renewBiometricCopy::SECURE_STORE_KEK_MODE_KEY#0": {
    trackerId: "SEC-34",
    reason: "Pre-existing lock mode write omits keychainAccessible (*_THIS_DEVICE_ONLY).",
  },
  "lib/db/kek-manager.ts::KekManager.createKek::SECURE_STORE_KEK_MODE_KEY#0": {
    trackerId: "SEC-34",
    reason: "Pre-existing lock mode write omits keychainAccessible (*_THIS_DEVICE_ONLY).",
  },
  "lib/db/kek-manager.ts::KekManager.createKek::SECURE_STORE_KEK_MODE_KEY#1": {
    trackerId: "SEC-34",
    reason: "Pre-existing lock mode write omits keychainAccessible (*_THIS_DEVICE_ONLY).",
  },
  "lib/db/kek-manager.ts::KekManager.createKek::SECURE_STORE_KEK_MODE_KEY#2": {
    trackerId: "SEC-34",
    reason: "Pre-existing lock mode write omits keychainAccessible (*_THIS_DEVICE_ONLY).",
  },
  "lib/db/kek-manager.ts::KekManager.createKek::SECURE_STORE_KEK_MODE_KEY#3": {
    trackerId: "SEC-34",
    reason: "Pre-existing lock mode write omits keychainAccessible (*_THIS_DEVICE_ONLY).",
  },
  "lib/db/kek-manager.ts::KekManager.enableBiometric::SECURE_STORE_KEK_MODE_KEY#0": {
    trackerId: "SEC-34",
    reason: "Pre-existing lock mode write omits keychainAccessible (*_THIS_DEVICE_ONLY).",
  },
  "lib/db/kek-manager.ts::KekManager.enableBiometric::SECURE_STORE_KEK_MODE_KEY#1": {
    trackerId: "SEC-34",
    reason: "Pre-existing lock mode write omits keychainAccessible (*_THIS_DEVICE_ONLY).",
  },
  "lib/db/kek-manager.ts::KekManager.tryUnwrapWithPinViaVault::SECURE_STORE_PIN_LOCKOUT_KEY#0": {
    trackerId: "SEC-34",
    reason: "Pre-existing PIN lockout counter write omits keychainAccessible (*_THIS_DEVICE_ONLY).",
  },
  "lib/db/kek-manager.ts::KekManager.tryUnwrapWithPinViaVault::SECURE_STORE_PIN_LOCKOUT_KEY#1": {
    trackerId: "SEC-34",
    reason: "Pre-existing PIN lockout counter write omits keychainAccessible (*_THIS_DEVICE_ONLY).",
  },
  "lib/db/kek-manager.ts::KekManager.tryUnwrapWithPinViaVault::SECURE_STORE_PIN_LOCKOUT_KEY#2": {
    trackerId: "SEC-34",
    reason: "Pre-existing PIN lockout counter write omits keychainAccessible (*_THIS_DEVICE_ONLY).",
  },
  "lib/db/kek-manager.ts::KekManager.tryUnwrapWithPinViaVault::SECURE_STORE_PIN_LOCKOUT_KEY#3": {
    trackerId: "SEC-34",
    reason: "Pre-existing PIN lockout counter write omits keychainAccessible (*_THIS_DEVICE_ONLY).",
  },
  "lib/db/kek-manager.ts::KekManager.tryUnwrapWithPinViaVault::SECURE_STORE_PIN_LOCKOUT_KEY#4": {
    trackerId: "SEC-34",
    reason: "Pre-existing PIN lockout counter write omits keychainAccessible (*_THIS_DEVICE_ONLY).",
  },
  "lib/db/kek-manager.ts::KekManager.tryUnwrapWithPinViaVault::SECURE_STORE_PIN_LOCKOUT_KEY#5": {
    trackerId: "SEC-34",
    reason: "Pre-existing PIN lockout counter write omits keychainAccessible (*_THIS_DEVICE_ONLY).",
  },
  "lib/db/kek-manager.ts::KekManager.tryUnwrapWithPinViaVault::SECURE_STORE_PIN_LOCKOUT_KEY#6": {
    trackerId: "SEC-34",
    reason: "Pre-existing PIN lockout counter write omits keychainAccessible (*_THIS_DEVICE_ONLY).",
  },
  "lib/db/kek-manager.ts::KekManager.unwrapWithPinBytes::SECURE_STORE_PIN_LOCKOUT_KEY#0": {
    trackerId: "SEC-34",
    reason: "Pre-existing PIN lockout counter write omits keychainAccessible (*_THIS_DEVICE_ONLY).",
  },
  "lib/db/kek-manager.ts::KekManager.unwrapWithPinBytes::SECURE_STORE_PIN_LOCKOUT_KEY#1": {
    trackerId: "SEC-34",
    reason: "Pre-existing PIN lockout counter write omits keychainAccessible (*_THIS_DEVICE_ONLY).",
  },
  "lib/db/kek-manager.ts::KekManager.unwrapWithPinBytes::SECURE_STORE_PIN_LOCKOUT_KEY#2": {
    trackerId: "SEC-34",
    reason: "Pre-existing PIN lockout counter write omits keychainAccessible (*_THIS_DEVICE_ONLY).",
  },
  "lib/db/kek-manager.ts::KekManager.unwrapWithPinBytes::SECURE_STORE_PIN_LOCKOUT_KEY#3": {
    trackerId: "SEC-34",
    reason: "Pre-existing PIN lockout counter write omits keychainAccessible (*_THIS_DEVICE_ONLY).",
  },
  "lib/db/kek-manager.ts::KekManager.setPinAttemptLimit::SECURE_STORE_PIN_ATTEMPT_LIMIT_KEY#0": {
    trackerId: "SEC-34",
    reason: "Pre-existing PIN attempt limit write omits keychainAccessible (*_THIS_DEVICE_ONLY).",
  },

  // Additional pre-existing calls outside kek-manager.ts discovered during guard setup.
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
  "SEC-34": 32,
  "SEC-44": 5,
});
