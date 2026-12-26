/**
 * Ratchet allow-list for lib/security/async-storage-audit.test.ts.
 *
 * Every AsyncStorage write (setItem, multiSet, Zustand persist with AsyncStorage, or defaulted
 * adapter wrapper) MUST appear here with an explicit classification:
 *   - "non-sensitive": safe preferences/markers/timestamps with no secret material.
 *   - "encrypted-envelope": ciphertext whose key lives in hardware-backed SecureStore.
 *   - "sensitive-violation": known bug tracked by trackerId (ratcheted for removal).
 *
 * Adding a new AsyncStorage key fails until deliberately classified here.
 * Removing a write requires removing its entry here; stale entries fail the test.
 */
import type { AsyncStorageAllowlistEntry } from "./async-storage-audit";

export const ASYNC_STORAGE_ALLOWLIST: Readonly<Record<string, AsyncStorageAllowlistEntry>> = Object.freeze({
  // --- Encrypted envelope (AES-256-GCM; key in Keychain/Keystore WHEN_UNLOCKED_THIS_DEVICE_ONLY) ---
  "lib/telemetry/crash-storage.ts::createEncryptedCrashStorage.setItem::setItem::gdot_crash_reports_enc_v2": {
    classification: "encrypted-envelope",
    reason: "Stores only AES-256-GCM encrypted crash buffer; 32-byte key stays in SecureStore (*_THIS_DEVICE_ONLY).",
  },

  // --- Reviewed non-sensitive entries ---
  'lib/identity/group-catchup-marker.ts::groupCatchUpMarker.mark::setItem::activeNames().asyncPrefix("gdot.link.groupsCaughtUp.")+deviceId.toLowerCase()': {
    classification: "non-sensitive",
    reason: "Boolean 1 marker per deviceId (matches identity via directory name only); wiped by profile-wipe.",
  },
  "lib/push/push-transport.ts::PushFallbackController.migrateLegacyModeOnce::setItem::this.storageKey": {
    classification: "non-sensitive",
    reason: "One-time SEC-31 migration of push transport enum (auto/direct/off) from gdot_push_mode_v1 into per-profile gdot.push.mode.* key (wiped by profile-wipe and stopAndClear).",
  },
  "lib/push/push-transport.ts::PushFallbackController.setMode::setItem::this.storageKey": {
    classification: "non-sensitive",
    reason: "Stores push transport enum (auto/direct/off) under per-profile gdot.push.mode.* key (wiped by profile-wipe and stopAndClear).",
  },
  "lib/storage/profile-prefs-storage.ts::setItem::setItem::resolveProfilePrefName(name)": {
    classification: "non-sensitive",
    reason: "Profile-scoped AsyncStorage adapter for non-sensitive UI preference stores (gdot.prefs.* / gdot.prefs.p.<id>.*).",
  },
  "stores/input-store.ts::useInputStore::zustand-persist::PROFILE_PREF_KEYS.composer": {
    classification: "non-sensitive",
    reason: "Profile-scoped composer UI prefs only (recordMode voice/video and recordHintSeen; drafts live in SQLCipher).",
  },
  "stores/media-store.ts::useMediaStore::zustand-persist::PROFILE_PREF_KEYS.media": {
    classification: "non-sensitive",
    reason: "Profile-scoped non-sensitive media auto-download, autoplay, and quality preference toggles.",
  },
  "stores/settings-store.ts::useSettingsStore::zustand-persist::PROFILE_PREF_KEYS.settings": {
    classification: "non-sensitive",
    reason: "Profile-scoped non-sensitive app UI/toggle preferences.",
  },
  "stores/theme-store.ts::useThemeStore::zustand-persist::PROFILE_PREF_KEYS.theme": {
    classification: "non-sensitive",
    reason: "Profile-scoped app theme palette and color scheme preference.",
  },
});

/** Strict per-tracker-ID ratchet caps for sensitive-violation entries. */
export const ASYNC_STORAGE_ALLOWLIST_CAPS: Readonly<Record<string, number>> = Object.freeze({});

/** Strict count caps per classification so reviewed entries cannot grow silently. */
export const ASYNC_STORAGE_CLASSIFICATION_CAPS: Readonly<Record<string, number>> = Object.freeze({
  "encrypted-envelope": 1,
  "non-sensitive": 8,
});
