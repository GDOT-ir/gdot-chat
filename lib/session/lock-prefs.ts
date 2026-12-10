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

import { SECURE_STORE_LOCK_PREFS_KEY } from "@/lib/db/constants";

export { SECURE_STORE_LOCK_PREFS_KEY };

export const LOCK_TIMEOUT_OPTIONS_MS = [0, 30_000, 60_000, 300_000, 900_000] as const;
export const IDLE_LOCK_OPTIONS_MS = [0, 120_000, 300_000, 900_000] as const;
export type LockTimeoutMs = (typeof LOCK_TIMEOUT_OPTIONS_MS)[number];
export type IdleLockMs = (typeof IDLE_LOCK_OPTIONS_MS)[number];

export type LockPrefs = {
  timeoutMs: LockTimeoutMs;
  idleMs: IdleLockMs;
  hideInSwitcher: boolean;
  screenSecurity: boolean;
};

export function defaultLockPrefs(os: string = "android"): LockPrefs {
  return { timeoutMs: 0, idleMs: 0, hideInSwitcher: true, screenSecurity: os === "android" };
}

const isOneOf = <T extends number>(list: readonly T[], v: unknown): v is T => typeof v === "number" && (list as readonly number[]).includes(v);

/** Anything missing or unknown falls back to the default (never to a weaker lock than asked). */
export function parseLockPrefs(raw: string | null, defaults: LockPrefs): LockPrefs {
  if (!raw) return defaults;
  try {
    const p = JSON.parse(raw) as Record<string, unknown>;
    return {
      timeoutMs: isOneOf(LOCK_TIMEOUT_OPTIONS_MS, p.timeoutMs) ? p.timeoutMs : defaults.timeoutMs,
      idleMs: isOneOf(IDLE_LOCK_OPTIONS_MS, p.idleMs) ? p.idleMs : defaults.idleMs,
      hideInSwitcher: typeof p.hideInSwitcher === "boolean" ? p.hideInSwitcher : defaults.hideInSwitcher,
      screenSecurity: typeof p.screenSecurity === "boolean" ? p.screenSecurity : defaults.screenSecurity,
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

export async function saveLockPrefs(prefs: LockPrefs): Promise<void> {
  await SecureStore.setItemAsync(SECURE_STORE_LOCK_PREFS_KEY, JSON.stringify(prefs));
}

export async function deleteLockPrefs(): Promise<void> {
  await SecureStore.deleteItemAsync(SECURE_STORE_LOCK_PREFS_KEY);
}

export function lockTimeoutLabel(ms: number): string {
  if (ms === 0) return "Immediately";
  return ms < 60_000 ? `${ms / 1000} s` : `${ms / 60_000} min`;
}

export function idleLockLabel(ms: number): string {
  return ms === 0 ? "Off" : `${ms / 60_000} min`;
}
