import { beforeEach, describe, expect, it, vi } from "vitest";
import * as SecureStore from "expo-secure-store";
const asyncBacking = new Map<string, string>();
vi.mock("@react-native-async-storage/async-storage", () => ({
  default: {
    getItem: async (k: string) => asyncBacking.get(k) ?? null,
    setItem: async (k: string, v: string) => { asyncBacking.set(k, v); },
    removeItem: async (k: string) => { asyncBacking.delete(k); },
    multiRemove: async (keys: string[]) => { for (const k of keys) asyncBacking.delete(k); },
    getAllKeys: async () => [...asyncBacking.keys()],
    clear: async () => { asyncBacking.clear(); },
  },
}));
import AsyncStorage from "@react-native-async-storage/async-storage";

import type { LocalProfile } from "@/lib/db/profile-store";
import {
  isLegacySmashAuthKey,
  LEGACY_SMASH_AUTH_BASE_KEY,
  migrateLegacySmashAuthIfNeeded,
  parseLegacySmashAuthPhone,
} from "./legacy-auth-migration";

function makeMemoryProfileStore(initial: Partial<LocalProfile> = {}, failSave = false) {
  let state: LocalProfile = {
    displayName: "",
    bio: "",
    phoneE164: "",
    birthday: "",
    ...initial,
  };
  return {
    get: async () => ({ ...state }),
    save: async (updates: Partial<LocalProfile>) => {
      if (failSave) throw new Error("sqlcipher unavailable");
      state = { ...state, ...updates };
    },
    snapshot: () => ({ ...state }),
  };
}

beforeEach(async () => {
  (SecureStore as { __resetSecureStoreStub?: () => void }).__resetSecureStoreStub?.();
  await AsyncStorage.clear();
});

describe("SEC-45 Option 2: legacy smash_auth_v1 migration and retirement", () => {
  it("parses raw AuthUser and Zustand persist envelope phone identifiers only", () => {
    expect(parseLegacySmashAuthPhone(JSON.stringify({ id: "phone:+98912", method: "phone", identifier: "+989120001111" }))).toBe("+989120001111");
    expect(parseLegacySmashAuthPhone(JSON.stringify({ state: { user: { id: "phone:1", method: "phone", identifier: " +15551234567 " } } }))).toBe("+15551234567");
    expect(parseLegacySmashAuthPhone(JSON.stringify({ id: "email:a@b.c", method: "email", identifier: "a@b.c" }))).toBeNull();
    expect(parseLegacySmashAuthPhone("not-json")).toBeNull();
    expect(parseLegacySmashAuthPhone(null)).toBeNull();
  });

  it("identifies default and per-profile smash_auth_v1 keys only", () => {
    expect(isLegacySmashAuthKey("smash_auth_v1")).toBe(true);
    expect(isLegacySmashAuthKey("smash_auth_v1.p.work")).toBe(true);
    expect(isLegacySmashAuthKey("smash_auth_v1_other")).toBe(false);
    expect(isLegacySmashAuthKey("smash_settings_v1")).toBe(false);
  });

  it("migrates phone from SecureStore to SQLCipher and wipes both SecureStore and AsyncStorage copies", async () => {
    const profileStore = makeMemoryProfileStore();
    await SecureStore.setItemAsync(
      LEGACY_SMASH_AUTH_BASE_KEY,
      JSON.stringify({ id: "phone:+15550001", method: "phone", identifier: "+15550001" }),
    );
    await AsyncStorage.setItem(
      LEGACY_SMASH_AUTH_BASE_KEY,
      JSON.stringify({ id: "phone:+15550002", method: "phone", identifier: "+15550002" }),
    );

    const res = await migrateLegacySmashAuthIfNeeded({ profileStore, platformOs: "ios" });
    expect(res.migratedPhone).toBe(true);
    expect(res.clearedSecureStore).toBe(true);
    expect(res.clearedAsyncStorage).toBe(true);
    expect(profileStore.snapshot().phoneE164).toBe("+15550001");
    expect(await SecureStore.getItemAsync(LEGACY_SMASH_AUTH_BASE_KEY)).toBeNull();
    expect(await AsyncStorage.getItem(LEGACY_SMASH_AUTH_BASE_KEY)).toBeNull();

    // Idempotent second run.
    const second = await migrateLegacySmashAuthIfNeeded({ profileStore, platformOs: "ios" });
    expect(second.migratedPhone).toBe(false);
    expect(second.clearedSecureStore).toBe(false);
    expect(second.clearedAsyncStorage).toBe(false);
  });

  it("supports per-profile keys without touching other profiles", async () => {
    const profileStore = makeMemoryProfileStore();
    const keyA = "smash_auth_v1.p.alpha";
    const keyB = "smash_auth_v1.p.beta";
    await AsyncStorage.setItem(keyA, JSON.stringify({ state: { user: { method: "phone", identifier: "+15559999" } } }));
    await AsyncStorage.setItem(keyB, JSON.stringify({ state: { user: { method: "phone", identifier: "+15558888" } } }));

    const res = await migrateLegacySmashAuthIfNeeded({ profileStore, key: keyA, platformOs: "android" });
    expect(res.migratedPhone).toBe(true);
    expect(profileStore.snapshot().phoneE164).toBe("+15559999");
    expect(await AsyncStorage.getItem(keyA)).toBeNull();
    expect(await AsyncStorage.getItem(keyB)).not.toBeNull();
  });

  it("preserves existing SQLCipher phoneE164 and still wipes old plaintext copies", async () => {
    const profileStore = makeMemoryProfileStore({ phoneE164: "+15551111" });
    await AsyncStorage.setItem(
      LEGACY_SMASH_AUTH_BASE_KEY,
      JSON.stringify({ id: "phone:+15552222", method: "phone", identifier: "+15552222" }),
    );
    const res = await migrateLegacySmashAuthIfNeeded({ profileStore, platformOs: "ios" });
    expect(res.migratedPhone).toBe(false);
    expect(res.clearedAsyncStorage).toBe(true);
    expect(profileStore.snapshot().phoneE164).toBe("+15551111");
    expect(await AsyncStorage.getItem(LEGACY_SMASH_AUTH_BASE_KEY)).toBeNull();
  });

  it("keeps old copies intact if SQLCipher save fails so the next unlock retries", async () => {
    const failing = makeMemoryProfileStore({}, true);
    await AsyncStorage.setItem(
      LEGACY_SMASH_AUTH_BASE_KEY,
      JSON.stringify({ method: "phone", identifier: "+15553333" }),
    );
    await expect(migrateLegacySmashAuthIfNeeded({ profileStore: failing, platformOs: "ios" })).rejects.toThrow("sqlcipher");
    expect(await AsyncStorage.getItem(LEGACY_SMASH_AUTH_BASE_KEY)).not.toBeNull();
  });

  it("on web wipes all smash_auth_v1* keys without storing anything personal", async () => {
    const profileStore = makeMemoryProfileStore();
    await AsyncStorage.setItem("smash_auth_v1", JSON.stringify({ method: "phone", identifier: "+15554444" }));
    await AsyncStorage.setItem("smash_auth_v1.p.work", JSON.stringify({ method: "email", identifier: "a@example.com" }));
    await AsyncStorage.setItem("smash_settings_v1", "{}");

    const res = await migrateLegacySmashAuthIfNeeded({ profileStore, platformOs: "web" });
    expect(res.migratedPhone).toBe(false);
    expect(res.clearedAsyncStorage).toBe(true);
    expect(res.clearedAsyncKeys.sort()).toEqual(["smash_auth_v1", "smash_auth_v1.p.work"]);
    expect(profileStore.snapshot().phoneE164).toBe("");
    expect(await AsyncStorage.getItem("smash_settings_v1")).toBe("{}");
  });
});
