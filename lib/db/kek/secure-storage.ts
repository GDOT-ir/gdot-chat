import * as SecureStore from "expo-secure-store";

import {
  SECURE_STORE_DURESS_KEY,
  SECURE_STORE_KEK_ACCESSIBILITY_MIGRATED_KEY,
  SECURE_STORE_KEK_BIO_FORMAT_KEY,
  SECURE_STORE_KEK_KEY,
  SECURE_STORE_KEK_MODE_KEY,
  SECURE_STORE_KEK_PRESENT_KEY,
  SECURE_STORE_LOCAL_KEY_ENVELOPE_KEY,
  SECURE_STORE_PIN_ATTEMPT_LIMIT_KEY,
  SECURE_STORE_PIN_LOCKOUT_KEY,
  SECURE_STORE_PIN_WRAPPED_KEK_KEY,
} from "../constants";

/**
 * Single SEC-34 write choke point for all kek-manager SecureStore items.
 *
 * Always passes `keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY` so iOS Keychain
 * items are excluded from iCloud Backup and device-to-device migration. Android ignores
 * `keychainAccessible` (Android uses Keystore + backup XML rules instead).
 * Existing `requireAuthentication` / `authenticationPrompt` options are preserved.
 */
/**
 * Shared SEC-34 / SEC-44 SecureStore options: readable only while unlocked, excluded from iCloud
 * Backup and device-to-device migration.
 */
export const WHEN_UNLOCKED_THIS_DEVICE_ONLY_OPTIONS: SecureStore.SecureStoreOptions = {
  keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY,
};

export async function secureSet(
  key: string,
  value: string,
  options?: Omit<SecureStore.SecureStoreOptions, "keychainAccessible">,
): Promise<void> {
  await SecureStore.setItemAsync(key, value, {
    ...options,
    keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY,
  });
}

export async function secureGet(
  key: string,
  options?: SecureStore.SecureStoreOptions,
): Promise<string | null> {
  return SecureStore.getItemAsync(key, options);
}

export async function secureDelete(
  key: string,
  options?: SecureStore.SecureStoreOptions,
): Promise<void> {
  await SecureStore.deleteItemAsync(key, options);
}

/**
 * Non-auth kek-manager SecureStore keys safe to read and rewrite silently after unlock
 * (no biometric prompt). On iOS `expo-secure-store` 58, `get` matches by service+key regardless
 * of `kSecAttrAccessible`, and `set` calls `SecItemUpdate` with the new `kSecAttrAccessible`
 * directly on duplicate items — no delete-first is needed.
 */
export const MIGRATED_KEK_SECURE_STORE_KEYS = Object.freeze([
  SECURE_STORE_LOCAL_KEY_ENVELOPE_KEY,
  SECURE_STORE_KEK_MODE_KEY,
  SECURE_STORE_KEK_PRESENT_KEY,
  SECURE_STORE_KEK_BIO_FORMAT_KEY,
  SECURE_STORE_PIN_LOCKOUT_KEY,
  SECURE_STORE_PIN_ATTEMPT_LIMIT_KEY,
  SECURE_STORE_DURESS_KEY,
] as const);

/**
 * Keys intentionally skipped by the silent migration:
 * - SECURE_STORE_KEK_KEY: legacy "p1" biometric copy stored with `requireAuthentication: true`.
 *   Reading/updating it on iOS can trigger a Face ID / Touch ID prompt; it is rewritten with
 *   `WHEN_UNLOCKED_THIS_DEVICE_ONLY` when biometric is renewed/re-enrolled or migrated to p2.
 * - SECURE_STORE_PIN_WRAPPED_KEK_KEY: retired pre-round-2 blob (never unlocked; deleted on write/wipe).
 */
export const SKIPPED_KEK_SECURE_STORE_KEYS = Object.freeze([
  SECURE_STORE_KEK_KEY,
  SECURE_STORE_PIN_WRAPPED_KEK_KEY,
] as const);

export interface AccessibilityMigrationMarker {
  v: 1;
  complete: boolean;
  done: string[];
}

export interface AccessibilityMigrationResult {
  alreadyComplete: boolean;
  complete: boolean;
  migrated: string[];
  failed: string[];
  skipped: readonly string[];
}

function parseMigrationMarker(raw: string | null): AccessibilityMigrationMarker | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<AccessibilityMigrationMarker>;
    if (
      parsed &&
      parsed.v === 1 &&
      typeof parsed.complete === "boolean" &&
      Array.isArray(parsed.done) &&
      parsed.done.every((k) => typeof k === "string")
    ) {
      return { v: 1, complete: parsed.complete, done: parsed.done };
    }
    return null;
  } catch {
    return null;
  }
}

async function writeMigrationMarker(marker: AccessibilityMigrationMarker): Promise<void> {
  await secureSet(SECURE_STORE_KEK_ACCESSIBILITY_MIGRATED_KEY, JSON.stringify(marker));
}

/**
 * One-time, idempotent, crash-safe migration that rewrites existing non-auth kek SecureStore
 * items with `WHEN_UNLOCKED_THIS_DEVICE_ONLY`.
 *
 * For each key not yet marked done:
 *   1. Read current value; if null, mark done.
 *   2. Rewrite via `secureSet(key, value)`.
 *   3. Read back and verify exact equality before recording the key as done.
 *   4. Persist partial progress marker so a mid-run crash resumes without redoing completed keys.
 * Only sets `complete: true` once every non-auth key succeeds. Never throws away existing data.
 */
export async function migrateKekSecureStoreAccessibility(): Promise<AccessibilityMigrationResult> {
  const existing = parseMigrationMarker(
    await secureGet(SECURE_STORE_KEK_ACCESSIBILITY_MIGRATED_KEY).catch(() => null),
  );
  if (existing?.complete) {
    return {
      alreadyComplete: true,
      complete: true,
      migrated: [],
      failed: [],
      skipped: SKIPPED_KEK_SECURE_STORE_KEYS,
    };
  }

  const done = new Set<string>(existing?.done ?? []);
  const migrated: string[] = [];
  const failed: string[] = [];

  for (const key of MIGRATED_KEK_SECURE_STORE_KEYS) {
    if (done.has(key)) continue;
    try {
      const value = await secureGet(key);
      if (value === null) {
        done.add(key);
        continue;
      }
      await secureSet(key, value);
      const verified = await secureGet(key);
      if (verified !== value) {
        throw new Error("Verification mismatch after accessibility migration");
      }
      done.add(key);
      migrated.push(key);
      // Persist progress so a crash midway skips already-verified keys on the next unlock.
      await writeMigrationMarker({ v: 1, complete: false, done: [...done] }).catch(() => undefined);
    } catch {
      failed.push(key);
    }
  }

  const complete = failed.length === 0;
  if (complete) {
    await writeMigrationMarker({ v: 1, complete: true, done: [...done] });
  }

  return {
    alreadyComplete: false,
    complete,
    migrated,
    failed,
    skipped: SKIPPED_KEK_SECURE_STORE_KEYS,
  };
}
