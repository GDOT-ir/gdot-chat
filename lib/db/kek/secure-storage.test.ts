import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as SecureStore from "expo-secure-store";
import {
  SECURE_STORE_DURESS_KEY,
  SECURE_STORE_KEK_ACCESSIBILITY_MIGRATED_KEY,
  SECURE_STORE_KEK_BIO_FORMAT_KEY,
  SECURE_STORE_KEK_KEY,
  SECURE_STORE_KEK_MODE_KEY,
  SECURE_STORE_KEK_PRESENT_KEY,
  SECURE_STORE_LOCAL_KEY_ENVELOPE_KEY,
  SECURE_STORE_LOCK_PREFS_KEY,
  SECURE_STORE_PIN_ATTEMPT_LIMIT_KEY,
  SECURE_STORE_PIN_LOCKOUT_KEY,
  SECURE_STORE_PIN_WRAPPED_KEK_KEY,
} from "@/lib/db/constants";
import { KekManager } from "@/lib/db/kek-manager";
import { useFastPinKdf, useRealPinKdf } from "@/lib/test/fast-pin-kdf";
import {
  MIGRATED_KEK_SECURE_STORE_KEYS,
  migrateKekSecureStoreAccessibility,
  secureSet,
} from "./secure-storage";

type StubExtras = {
  __resetSecureStoreStub(): void;
  __clearCallLog(): void;
  __getGetCalls(): { key: string; options?: SecureStore.SecureStoreOptions }[];
  __getSetCalls(): { key: string; options?: SecureStore.SecureStoreOptions }[];
  __getLastOptions(key: string): SecureStore.SecureStoreOptions | undefined;
  __failNextGet(key: string, err: Error): void;
  __keys(): string[];
};

const stub = SecureStore as unknown as StubExtras;

describe("SEC-34 secureSet & accessibility migration", () => {
  afterEach(() => {
    useRealPinKdf();
  });

  beforeEach(() => {
    vi.restoreAllMocks();
    stub.__resetSecureStoreStub();
    useFastPinKdf();
  });

  it("secureSet always applies WHEN_UNLOCKED_THIS_DEVICE_ONLY while preserving auth options", async () => {
    await secureSet(SECURE_STORE_KEK_MODE_KEY, "pin");
    expect(stub.__getLastOptions(SECURE_STORE_KEK_MODE_KEY)).toEqual({
      keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY,
    });

    await secureSet(SECURE_STORE_KEK_KEY, "p1:abc", {
      requireAuthentication: true,
      authenticationPrompt: "Unlock",
    });
    expect(stub.__getLastOptions(SECURE_STORE_KEK_KEY)).toEqual({
      requireAuthentication: true,
      authenticationPrompt: "Unlock",
      keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY,
    });
  });

  it("migrates present non-auth keys, preserves values, skips auth/retired/foreign keys, and marks done", async () => {
    const seeded: Record<string, string> = {
      [SECURE_STORE_LOCAL_KEY_ENVELOPE_KEY]: '{"v":2,"test":true}',
      [SECURE_STORE_KEK_MODE_KEY]: "pin_biometric",
      [SECURE_STORE_KEK_PRESENT_KEY]: "1",
      [SECURE_STORE_KEK_BIO_FORMAT_KEY]: "p1",
      [SECURE_STORE_PIN_LOCKOUT_KEY]: '{"failedCount":0}',
      [SECURE_STORE_PIN_ATTEMPT_LIMIT_KEY]: "10",
      [SECURE_STORE_DURESS_KEY]: '{"dummy":true}',
      [SECURE_STORE_KEK_KEY]: "p1:" + "ab".repeat(32),
      [SECURE_STORE_PIN_WRAPPED_KEK_KEY]: "legacy-blob",
      [SECURE_STORE_LOCK_PREFS_KEY]: '{"autoLockSec":60}',
    };
    for (const [k, v] of Object.entries(seeded)) {
      await SecureStore.setItemAsync(k, v);
    }
    stub.__clearCallLog();

    const first = await migrateKekSecureStoreAccessibility();
    expect(first.alreadyComplete).toBe(false);
    expect(first.complete).toBe(true);
    expect(first.failed).toEqual([]);
    expect(first.migrated.sort()).toEqual([...MIGRATED_KEK_SECURE_STORE_KEYS].sort());

    for (const key of MIGRATED_KEK_SECURE_STORE_KEYS) {
      expect(await SecureStore.getItemAsync(key)).toBe(seeded[key]);
      expect(stub.__getLastOptions(key)?.keychainAccessible).toBe(
        SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY,
      );
    }

    // Marker itself is written with WHEN_UNLOCKED_THIS_DEVICE_ONLY.
    expect(stub.__getLastOptions(SECURE_STORE_KEK_ACCESSIBILITY_MIGRATED_KEY)?.keychainAccessible).toBe(
      SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY,
    );

    // Biometric, retired, and foreign keys are never touched.
    const touchedKeys = new Set([
      ...stub.__getGetCalls().map((c) => c.key),
      ...stub.__getSetCalls().map((c) => c.key),
    ]);
    expect(touchedKeys.has(SECURE_STORE_KEK_KEY)).toBe(false);
    expect(touchedKeys.has(SECURE_STORE_PIN_WRAPPED_KEK_KEY)).toBe(false);
    expect(touchedKeys.has(SECURE_STORE_LOCK_PREFS_KEY)).toBe(false);

    // Second run is idempotent: one read of the marker, zero writes.
    stub.__clearCallLog();
    const second = await migrateKekSecureStoreAccessibility();
    expect(second.alreadyComplete).toBe(true);
    expect(second.complete).toBe(true);
    expect(stub.__getSetCalls()).toHaveLength(0);
    expect(stub.__getGetCalls()).toHaveLength(1);
  });

  it("handles partial failure safely without losing data and retries only unfinished keys", async () => {
    await SecureStore.setItemAsync(SECURE_STORE_LOCAL_KEY_ENVELOPE_KEY, '{"v":2,"k":"keep"}');
    await SecureStore.setItemAsync(SECURE_STORE_KEK_MODE_KEY, "pin");
    await SecureStore.setItemAsync(SECURE_STORE_DURESS_KEY, '{"d":"keep"}');
    stub.__clearCallLog();

    stub.__failNextGet(SECURE_STORE_DURESS_KEY, new Error("transient keychain error"));
    const partial = await migrateKekSecureStoreAccessibility();
    expect(partial.complete).toBe(false);
    expect(partial.failed).toEqual([SECURE_STORE_DURESS_KEY]);
    expect(partial.migrated).toContain(SECURE_STORE_LOCAL_KEY_ENVELOPE_KEY);
    expect(partial.migrated).toContain(SECURE_STORE_KEK_MODE_KEY);
    expect(await SecureStore.getItemAsync(SECURE_STORE_DURESS_KEY)).toBe('{"d":"keep"}');

    // Retry only rewrites the previously failed key and then marks complete.
    stub.__clearCallLog();
    const retry = await migrateKekSecureStoreAccessibility();
    expect(retry.complete).toBe(true);
    expect(retry.failed).toEqual([]);
    expect(retry.migrated).toEqual([SECURE_STORE_DURESS_KEY]);
    expect(stub.__getSetCalls().map((c) => c.key)).not.toContain(SECURE_STORE_LOCAL_KEY_ENVELOPE_KEY);
    expect(stub.__getLastOptions(SECURE_STORE_DURESS_KEY)?.keychainAccessible).toBe(
      SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY,
    );
  });

  it("does not mark a key done if read-back verification mismatches", async () => {
    await SecureStore.setItemAsync(SECURE_STORE_KEK_MODE_KEY, "pin");
    const origGet = SecureStore.getItemAsync;
    let reads = 0;
    const spy = vi.spyOn(SecureStore, "getItemAsync").mockImplementation(async (key, opts) => {
      if (key === SECURE_STORE_KEK_MODE_KEY) {
        reads++;
        if (reads === 2) return "corrupted-readback";
      }
      return origGet(key, opts);
    });

    const res = await migrateKekSecureStoreAccessibility();
    expect(res.complete).toBe(false);
    expect(res.failed).toEqual([SECURE_STORE_KEK_MODE_KEY]);
    spy.mockRestore();

    const retry = await migrateKekSecureStoreAccessibility();
    expect(retry.complete).toBe(true);
    expect(retry.migrated).toEqual([SECURE_STORE_KEK_MODE_KEY]);
  });

  it("KekManager runs migration after successful unlock and wipeKek removes the marker", async () => {
    const pin = "pin-" + crypto.randomUUID().slice(0, 8) + "!!";
    const kek = new KekManager();
    await kek.createKek(pin);
    kek.clearCachedPassphrase();
    stub.__clearCallLog();

    await kek.getPassphraseForDb({ pin });
    expect(await SecureStore.getItemAsync(SECURE_STORE_KEK_ACCESSIBILITY_MIGRATED_KEY)).not.toBeNull();
    expect(
      stub.__getLastOptions(SECURE_STORE_LOCAL_KEY_ENVELOPE_KEY)?.keychainAccessible,
    ).toBe(SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY);

    await kek.wipeKek();
    expect(await SecureStore.getItemAsync(SECURE_STORE_KEK_ACCESSIBILITY_MIGRATED_KEY)).toBeNull();
    expect(stub.__keys().filter((k) => !k.startsWith("gdot.swkeys."))).toEqual([]);
  });
});
