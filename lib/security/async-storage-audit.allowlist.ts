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
  // --- Known sensitive violations (ratchet) ---
  "lib/session/sealed-sender-service.ts::AsyncStorageSealedSenderStore.setOwnDeliveryKey::setItem::this.prefix+own_key": {
    classification: "sensitive-violation",
    trackerId: "SEC-32",
    reason: "Stores own sealed-sender delivery key in plaintext AsyncStorage (not wiped on sign-out/duress).",
  },
  "lib/session/sealed-sender-service.ts::AsyncStorageSealedSenderStore.setPolicy::setItem::this.prefix+policy": {
    classification: "sensitive-violation",
    trackerId: "SEC-32",
    reason: "Stores sealed-sender policy metadata in plaintext AsyncStorage (not wiped on sign-out/duress).",
  },
  "lib/session/sealed-sender-service.ts::AsyncStorageSealedSenderStore.setPeerDeliveryKey::setItem::this.prefix+peer_+id": {
    classification: "sensitive-violation",
    trackerId: "SEC-32",
    reason: "Stores peer sealed-sender delivery keys and peer IDs in plaintext AsyncStorage.",
  },
  "lib/session/sealed-sender-service.ts::AsyncStorageSealedSenderStore.setGroupDeliveryKey::setItem::this.prefix+grp_+id": {
    classification: "sensitive-violation",
    trackerId: "SEC-32",
    reason: "Stores group sealed-sender delivery keys and group IDs in plaintext AsyncStorage.",
  },
  'stores/auth-store.ts::writeToFallback::setItem::activeNames().secureKey("smash_auth_v1")': {
    classification: "sensitive-violation",
    trackerId: "SEC-45",
    reason: "Legacy profile auth store falls back to plaintext AsyncStorage (smash_auth_v1) on SecureStore errors or web.",
  },
  "providers/auth-provider.tsx::writeToFallback::setItem::smash_auth_v1": {
    classification: "sensitive-violation",
    trackerId: "SEC-45",
    reason: "Unused legacy providers/auth-provider.tsx falls back to plaintext AsyncStorage (smash_auth_v1).",
  },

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
  "lib/push/push-transport.ts::PushFallbackController.setMode::setItem::this.storageKey": {
    classification: "non-sensitive",
    reason: "Stores push transport enum (auto/direct/off) under gdot_push_mode_v1 (matches key via field name).",
  },
  "lib/session/sender-key-share-log.ts::keyValueSenderKeyShareLog.update.next::setItem::keyOf(dev, groupId)": {
    classification: "non-sensitive",
    reason: "Metadata-only sender-key share progress under gdot.sk.share.* (device IDs, numeric keyId, timestamps; no secret key bytes); wiped by profile-wipe.",
  },
  "stores/input-store.ts::useInputStore::zustand-persist::gdot_composer_prefs_v1": {
    classification: "non-sensitive",
    reason: "Composer UI prefs only (recordMode voice/video and recordHintSeen; drafts live in SQLCipher).",
  },
  "stores/media-store.ts::useMediaStore::zustand-persist::smash_media_prefs_v1": {
    classification: "non-sensitive",
    reason: "Non-sensitive media auto-download, autoplay, and quality preference toggles.",
  },
  "stores/settings-store.ts::useSettingsStore::zustand-persist::smash_settings_v1": {
    classification: "non-sensitive",
    reason: "Non-sensitive app UI/toggle preferences.",
  },
  "stores/theme-store.ts::useThemeStore::zustand-persist::smash_theme_palette_v1": {
    classification: "non-sensitive",
    reason: "App theme palette and color scheme preference.",
  },
});

/** Strict per-tracker-ID ratchet caps for sensitive-violation entries. */
export const ASYNC_STORAGE_ALLOWLIST_CAPS: Readonly<Record<string, number>> = Object.freeze({
  "SEC-32": 4,
  "SEC-45": 2,
});

/** Strict count caps per classification so reviewed entries cannot grow silently. */
export const ASYNC_STORAGE_CLASSIFICATION_CAPS: Readonly<Record<string, number>> = Object.freeze({
  "encrypted-envelope": 1,
  "non-sensitive": 7,
  "sensitive-violation": 6,
});
