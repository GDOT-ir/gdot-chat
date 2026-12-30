/**
 * Phase 2 round 5: auto-lock and privacy-screen settings (D6 = "Immediately" by default).
 *
 *  - timeoutMs: how long the app may stay in the background before it locks (0 = immediately).
 *               No "never".
 *  - idleMs:    optional lock after this long without a touch while the app is open (0 = off).
 *  - hideInSwitcher: cover the app's preview in the app switcher (default on).
 *  - screenSecurity: block screenshots and screen recording (Android; default on there).
 *
 * Stored as one JSON value in SecureStore. None of it is secret; it is kept out of the zustand
 * stores because the lock decision must not wait for a store to hydrate. The destructive wipe
 * resets it with everything else.
 */
import * as SecureStore from "expo-secure-store";
import { Platform } from "react-native";

import {
  SECURE_STORE_LOCK_PREFS_ACCESSIBILITY_MIGRATED_KEY,
  SECURE_STORE_LOCK_PREFS_KEY,
} from "@/lib/db/constants";
import { WHEN_UNLOCKED_THIS_DEVICE_ONLY_OPTIONS } from "@/lib/db/kek/secure-storage";

import { t } from "@/lib/i18n";
export { SECURE_STORE_LOCK_PREFS_KEY };

/** SEC-44 Option 1: Lock/privacy prefs stay strictly unlocked-only and excluded from backups. */
export const LOCK_PREFS_SECURE_STORE_OPTIONS: SecureStore.SecureStoreOptions =
  WHEN_UNLOCKED_THIS_DEVICE_ONLY_OPTIONS;

export const LOCK_TIMEOUT_OPTIONS_MS = [0, 30_000, 60_000, 300_000, 900_000] as const;
export const IDLE_LOCK_OPTIONS_MS = [0, 120_000, 300_000, 900_000] as const;
export type LockTimeoutMs = (typeof LOCK_TIMEOUT_OPTIONS_MS)[number];
export type IdleLockMs = (typeof IDLE_LOCK_OPTIONS_MS)[number];

/** What the user chose as their app secret: digits only ("pin") or letters/symbols ("passphrase"). Not secret. */
export type SecretKind = "pin" | "passphrase";

export type LockPrefs = {
  timeoutMs: LockTimeoutMs;
  idleMs: IdleLockMs;
  hideInSwitcher: boolean;
  screenSecurity: boolean;
  /** Unset for installs created before this preference existed (lock screen then offers both inputs). */
  secretKind?: SecretKind;
};

export function defaultLockPrefs(os: string = "android"): LockPrefs {
  return { timeoutMs: 0, idleMs: 0, hideInSwitcher: true, screenSecurity: os === "android" };
}

const parseSecretKind = (v: unknown): SecretKind | undefined => (v === "pin" || v === "passphrase" ? v : undefined);

/** Digits only → "pin" (numeric keypad); anything else (letters, symbols, empty) → "passphrase". */
export function detectSecretKind(secret: string): SecretKind {
  return /^\d+$/.test(secret) ? "pin" : "passphrase";
}

/** Same detection for a PIN given as bytes, without creating an intermediate string. */
export function detectSecretKindFromPin(pin: string | Uint8Array): SecretKind {
  if (typeof pin === "string") return detectSecretKind(pin);
  if (pin.length === 0) return "passphrase";
  for (let i = 0; i < pin.length; i++) {
    const b = pin[i]!;
    if (b < 0x30 || b > 0x39) return "passphrase";
  }
  return "pin";
}

const isOneOf = <T extends number>(list: readonly T[], v: unknown): v is T => typeof v === "number" && (list as readonly number[]).includes(v);

/** Anything missing or unknown falls back to the default (never to a weaker lock than asked). */
export function parseLockPrefs(raw: string | null, defaults: LockPrefs): LockPrefs {
  if (!raw) return defaults;
  try {
    const p = JSON.parse(raw) as Record<string, unknown>;
    const secretKind = parseSecretKind(p.secretKind);
    return {
      timeoutMs: isOneOf(LOCK_TIMEOUT_OPTIONS_MS, p.timeoutMs) ? p.timeoutMs : defaults.timeoutMs,
      idleMs: isOneOf(IDLE_LOCK_OPTIONS_MS, p.idleMs) ? p.idleMs : defaults.idleMs,
      hideInSwitcher: typeof p.hideInSwitcher === "boolean" ? p.hideInSwitcher : defaults.hideInSwitcher,
      screenSecurity: typeof p.screenSecurity === "boolean" ? p.screenSecurity : defaults.screenSecurity,
      // Unknown or missing values stay unset (legacy behaviour: the lock screen offers both inputs).
      ...(secretKind ? { secretKind } : {}),
    };
  } catch {
    return defaults;
  }
}

export async function loadLockPrefs(defaults: LockPrefs): Promise<LockPrefs> {
  try {
    return parseLockPrefs(await SecureStore.getItemAsync(SECURE_STORE_LOCK_PREFS_KEY), defaults);
  } catch {
    return defaults;
  }
}

async function readStoredSecretKind(): Promise<SecretKind | undefined> {
  try {
    const raw = await SecureStore.getItemAsync(SECURE_STORE_LOCK_PREFS_KEY);
    if (!raw) return undefined;
    return parseSecretKind((JSON.parse(raw) as Record<string, unknown>).secretKind);
  } catch {
    return undefined;
  }
}

export async function saveLockPrefs(prefs: LockPrefs): Promise<void> {
  // Settings screens save the lock/privacy fields only; keep the stored secret kind unless the
  // caller passes one explicitly, so changing auto-lock never forgets PIN vs password.
  const secretKind = parseSecretKind(prefs.secretKind) ?? (await readStoredSecretKind());
  const rest = {
    timeoutMs: prefs.timeoutMs,
    idleMs: prefs.idleMs,
    hideInSwitcher: prefs.hideInSwitcher,
    screenSecurity: prefs.screenSecurity,
  };
  await SecureStore.setItemAsync(
    SECURE_STORE_LOCK_PREFS_KEY,
    JSON.stringify(secretKind ? { ...rest, secretKind } : rest),
    LOCK_PREFS_SECURE_STORE_OPTIONS,
  );
}

/** Read-modify-write: records PIN vs password while keeping every other lock preference. */
export async function saveSecretKind(kind: SecretKind): Promise<void> {
  const current = await loadLockPrefs(defaultLockPrefs(Platform.OS));
  await SecureStore.setItemAsync(
    SECURE_STORE_LOCK_PREFS_KEY,
    JSON.stringify({ ...current, secretKind: kind }),
    LOCK_PREFS_SECURE_STORE_OPTIONS,
  );
}

export async function deleteLockPrefs(): Promise<void> {
  await SecureStore.deleteItemAsync(SECURE_STORE_LOCK_PREFS_KEY);
  await SecureStore.deleteItemAsync(SECURE_STORE_LOCK_PREFS_ACCESSIBILITY_MIGRATED_KEY);
}

/**
 * One-time, idempotent, crash-safe migration rewriting existing lock prefs with
 * WHEN_UNLOCKED_THIS_DEVICE_ONLY (iOS applies kSecAttrAccessible at write time).
 */
export async function migrateLockPrefsAccessibility(): Promise<{ alreadyComplete: boolean; complete: boolean; migrated: boolean }> {
  const marker = await SecureStore.getItemAsync(SECURE_STORE_LOCK_PREFS_ACCESSIBILITY_MIGRATED_KEY).catch(() => null);
  if (marker === "1") {
    return { alreadyComplete: true, complete: true, migrated: false };
  }
  const existing = await SecureStore.getItemAsync(SECURE_STORE_LOCK_PREFS_KEY);
  let migrated = false;
  if (existing !== null) {
    await SecureStore.setItemAsync(
      SECURE_STORE_LOCK_PREFS_KEY,
      existing,
      LOCK_PREFS_SECURE_STORE_OPTIONS,
    );
    const verify = await SecureStore.getItemAsync(SECURE_STORE_LOCK_PREFS_KEY);
    if (verify !== existing) {
      return { alreadyComplete: false, complete: false, migrated: false };
    }
    migrated = true;
  }
  await SecureStore.setItemAsync(
    SECURE_STORE_LOCK_PREFS_ACCESSIBILITY_MIGRATED_KEY,
    "1",
    LOCK_PREFS_SECURE_STORE_OPTIONS,
  );
  return { alreadyComplete: false, complete: true, migrated };
}

export function lockTimeoutLabel(ms: number): string {
  if (ms === 0) return t("lockTimeout.immediately");
  return ms < 60_000 ? `${ms / 1000} s` : `${ms / 60_000} min`;
}

export function idleLockLabel(ms: number): string {
  return ms === 0 ? t("mesh.off") : `${ms / 60_000} min`;
}
