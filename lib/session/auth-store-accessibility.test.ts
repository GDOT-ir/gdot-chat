import { beforeEach, describe, expect, it, vi } from "vitest";
import * as SecureStore from "expo-secure-store";

import { SECURE_STORE_AUTH_ACCESSIBILITY_MIGRATED_KEY } from "@/lib/db/constants";
import {
  AUTH_IDENTIFIER_SECURE_STORE_OPTIONS,
  AuthStore,
  migrateAuthIdentifierAccessibility,
  REFRESH_TOKEN_SECURE_STORE_OPTIONS,
} from "./auth-store";

type Stub = {
  __resetSecureStoreStub: () => void;
  __getLastOptions: (key: string) => SecureStore.SecureStoreOptions | undefined;
  __getSetCalls: () => { key: string; options?: SecureStore.SecureStoreOptions }[];
  __clearCallLog: () => void;
};

const stub = SecureStore as unknown as Stub;

beforeEach(() => {
  stub.__resetSecureStoreStub();
  vi.restoreAllMocks();
});

describe("SEC-44: AuthStore identifier keychain accessibility and migration", () => {
  it("setTokens writes userId and deviceId with AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY and notify token with WHEN_UNLOCKED_THIS_DEVICE_ONLY", async () => {
    const store = new AuthStore();
    await store.setTokens({
      userId: "user-fixture-1",
      deviceId: "device-fixture-1",
      accessToken: "offline.token",
      refreshToken: "offline.refresh",
      accessTokenExpiresAt: new Date(Date.now() + 60_000).toISOString(),
      notifyToken: "notify.fixture.jwt",
    });

    expect(stub.__getLastOptions("gdot.auth.userId")).toEqual(AUTH_IDENTIFIER_SECURE_STORE_OPTIONS);
    expect(stub.__getLastOptions("gdot.auth.deviceId")).toEqual(AUTH_IDENTIFIER_SECURE_STORE_OPTIONS);
    expect(stub.__getLastOptions("gdot.auth.notify")).toEqual(REFRESH_TOKEN_SECURE_STORE_OPTIONS);
    expect(AUTH_IDENTIFIER_SECURE_STORE_OPTIONS.keychainAccessible).toBe(
      SecureStore.AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY,
    );
    expect(REFRESH_TOKEN_SECURE_STORE_OPTIONS.keychainAccessible).toBe(
      SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY,
    );
  });

  it("migrateAuthIdentifierAccessibility rewrites legacy items once and is idempotent", async () => {
    // Seed pre-SEC-44 values without keychainAccessible options.
    await SecureStore.setItemAsync("gdot.auth.userId", "legacy-user-42");
    await SecureStore.setItemAsync("gdot.auth.deviceId", "legacy-dev-42");
    stub.__clearCallLog();

    const first = await migrateAuthIdentifierAccessibility();
    expect(first.alreadyComplete).toBe(false);
    expect(first.complete).toBe(true);
    expect(first.failed).toEqual([]);
    expect(first.migrated).toEqual(["gdot.auth.userId", "gdot.auth.deviceId"]);
    expect(stub.__getLastOptions("gdot.auth.userId")).toEqual(AUTH_IDENTIFIER_SECURE_STORE_OPTIONS);
    expect(stub.__getLastOptions("gdot.auth.deviceId")).toEqual(AUTH_IDENTIFIER_SECURE_STORE_OPTIONS);
    expect(stub.__getLastOptions(SECURE_STORE_AUTH_ACCESSIBILITY_MIGRATED_KEY)).toEqual(
      REFRESH_TOKEN_SECURE_STORE_OPTIONS,
    );
    expect(await SecureStore.getItemAsync("gdot.auth.userId")).toBe("legacy-user-42");
    expect(await SecureStore.getItemAsync("gdot.auth.deviceId")).toBe("legacy-dev-42");

    stub.__clearCallLog();
    const second = await migrateAuthIdentifierAccessibility();
    expect(second.alreadyComplete).toBe(true);
    expect(second.complete).toBe(true);
    expect(stub.__getSetCalls()).toEqual([]);
  });

  it("recovers cleanly after a partial write failure without redoing completed keys", async () => {
    await SecureStore.setItemAsync("gdot.auth.userId", "u-partial");
    await SecureStore.setItemAsync("gdot.auth.deviceId", "d-partial");
    stub.__clearCallLog();

    const realSet = SecureStore.setItemAsync;
    const spy = vi.spyOn(SecureStore, "setItemAsync").mockImplementation(async (k, v, o) => {
      if (k === "gdot.auth.deviceId") throw new Error("simulated keychain transient error");
      return realSet(k, v, o);
    });

    const partial = await migrateAuthIdentifierAccessibility();
    expect(partial.complete).toBe(false);
    expect(partial.migrated).toEqual(["gdot.auth.userId"]);
    expect(partial.failed).toEqual(["gdot.auth.deviceId"]);

    spy.mockRestore();
    stub.__clearCallLog();

    const retry = await migrateAuthIdentifierAccessibility();
    expect(retry.complete).toBe(true);
    expect(retry.migrated).toEqual(["gdot.auth.deviceId"]);
    expect(stub.__getSetCalls().some((c) => c.key === "gdot.auth.userId")).toBe(false);
    expect(stub.__getLastOptions("gdot.auth.deviceId")).toEqual(AUTH_IDENTIFIER_SECURE_STORE_OPTIONS);
  });

  it("clear removes the migration marker alongside userId and deviceId", async () => {
    const store = new AuthStore();
    await store.setTokens({
      userId: "u-clear",
      deviceId: "d-clear",
      accessToken: "offline.t",
      refreshToken: "offline.r",
      accessTokenExpiresAt: new Date(Date.now() + 60_000).toISOString(),
    });
    await migrateAuthIdentifierAccessibility();
    expect(await SecureStore.getItemAsync(SECURE_STORE_AUTH_ACCESSIBILITY_MIGRATED_KEY)).not.toBeNull();

    await store.clear();
    expect(await SecureStore.getItemAsync("gdot.auth.userId")).toBeNull();
    expect(await SecureStore.getItemAsync("gdot.auth.deviceId")).toBeNull();
    expect(await SecureStore.getItemAsync(SECURE_STORE_AUTH_ACCESSIBILITY_MIGRATED_KEY)).toBeNull();
  });
});
