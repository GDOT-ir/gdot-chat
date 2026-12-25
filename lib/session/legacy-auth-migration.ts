/**
 * SEC-45 Option 2: One-time, idempotent, per-profile migration retiring the legacy
 * smash_auth_v1 store (stores/auth-store.ts and providers/auth-provider.tsx).
 *
 * - On native (iOS / Android): reads any leftover smash_auth_v1 copy (active profile key from
 *   SecureStore first, then AsyncStorage fallback), moves any phone identifier into SQLCipher
 *   local_profile.phone_e164 when not already set, then wipes BOTH old copies.
 *   Never writes plaintext to AsyncStorage or SecureStore. If SQLCipher save throws, leaves the
 *   old copy intact so the next unlock retries.
 * - On web: never reads or persists personal identifiers into AsyncStorage; removes any leftover
 *   smash_auth_v1 / smash_auth_v1.p.* AsyncStorage keys.
 */
import AsyncStorage from "@react-native-async-storage/async-storage";
import * as SecureStore from "expo-secure-store";
import { Platform } from "react-native";

import type { IProfileStore } from "@/lib/db/profile-store";
import { activeNames } from "@/lib/servers/active-profile";

export const LEGACY_SMASH_AUTH_BASE_KEY = "smash_auth_v1";

export interface LegacySmashAuthMigrationResult {
  migratedPhone: boolean;
  clearedSecureStore: boolean;
  clearedAsyncStorage: boolean;
  clearedAsyncKeys: string[];
  platform: string;
}

type LegacyUserCandidate = {
  method?: unknown;
  identifier?: unknown;
};

/** Parses both raw AuthUser JSON and Zustand persist envelope JSON. */
export function parseLegacySmashAuthPhone(raw: string | null): string | null {
  if (!raw) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object") return null;
  const obj = parsed as {
    state?: { user?: LegacyUserCandidate | null };
    user?: LegacyUserCandidate | null;
  } & LegacyUserCandidate;
  const candidate: LegacyUserCandidate | null =
    obj.state && typeof obj.state === "object" && obj.state.user && typeof obj.state.user === "object"
      ? obj.state.user
      : obj.user && typeof obj.user === "object"
        ? obj.user
        : obj;
  if (!candidate) return null;
  if (candidate.method !== "phone" || typeof candidate.identifier !== "string") return null;
  const trimmed = candidate.identifier.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function isLegacySmashAuthKey(key: string): boolean {
  return key === LEGACY_SMASH_AUTH_BASE_KEY || key.startsWith(LEGACY_SMASH_AUTH_BASE_KEY + ".p.");
}

export async function migrateLegacySmashAuthIfNeeded(deps: {
  profileStore: Pick<IProfileStore, "get" | "save">;
  key?: string;
  platformOs?: string;
}): Promise<LegacySmashAuthMigrationResult> {
  const os = deps.platformOs ?? Platform.OS;
  const key = deps.key ?? activeNames().secureKey(LEGACY_SMASH_AUTH_BASE_KEY);

  if (os === "web") {
    const clearedAsyncKeys: string[] = [];
    try {
      const allKeys = await AsyncStorage.getAllKeys();
      const targets = allKeys.filter(isLegacySmashAuthKey);
      if (targets.length > 0) {
        await AsyncStorage.multiRemove(targets);
        clearedAsyncKeys.push(...targets);
      }
    } catch {
      // Non-fatal on web cleanup
    }
    return {
      migratedPhone: false,
      clearedSecureStore: false,
      clearedAsyncStorage: clearedAsyncKeys.length > 0,
      clearedAsyncKeys,
      platform: os,
    };
  }

  let secureRaw: string | null = null;
  let asyncRaw: string | null = null;

  try {
    if (typeof SecureStore.getItemAsync === "function") {
      secureRaw = await SecureStore.getItemAsync(key);
    }
  } catch {
    secureRaw = null;
  }

  try {
    asyncRaw = await AsyncStorage.getItem(key);
  } catch {
    asyncRaw = null;
  }

  const candidatePhone = parseLegacySmashAuthPhone(secureRaw) ?? parseLegacySmashAuthPhone(asyncRaw);
  let migratedPhone = false;

  if (candidatePhone) {
    // If SQLCipher fails, let this throw before deleting old copies so the next unlock retries.
    const current = await deps.profileStore.get();
    if (!current.phoneE164.trim()) {
      await deps.profileStore.save({ phoneE164: candidatePhone });
      migratedPhone = true;
    }
  }

  let clearedSecureStore = false;
  if (typeof SecureStore.deleteItemAsync === "function" && (secureRaw !== null || asyncRaw !== null)) {
    try {
      await SecureStore.deleteItemAsync(key);
      clearedSecureStore = secureRaw !== null;
    } catch {
      // Non-fatal if key does not exist or platform delete fails
    }
  }

  let clearedAsyncStorage = false;
  const clearedAsyncKeys: string[] = [];
  if (asyncRaw !== null) {
    await AsyncStorage.removeItem(key);
    clearedAsyncStorage = true;
    clearedAsyncKeys.push(key);
  }

  return {
    migratedPhone,
    clearedSecureStore,
    clearedAsyncStorage,
    clearedAsyncKeys,
    platform: os,
  };
}
