/**
 * Phase 2 round 5 (E2E, KekManager over the SecureStore stub and a hardware-key stub): an unlock
 * that finishes after the app was locked is discarded (SEC-15) — PIN and fingerprint — a normal
 * unlock afterwards works, and a wipe resets the auto-lock settings. Fresh store, hardware and
 * PINs per test.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as SecureStore from "expo-secure-store";
import { __resetBiometricStub, __setBiometricStub, SecurityLevel } from "expo-local-authentication";

import { setPinArgon2DeriveForTests } from "@/lib/crypto/pin-argon2";
import { resetPinKdfStateForTests, setPinKdfCalibrationClockForTests } from "@/lib/crypto/pin-kek";
import { KekManager } from "@/lib/db/kek-manager";
import { HardwareKeys } from "@/lib/identity/hardware-keys";
import { MemorySecretStorage, SoftwareKeyBackend } from "@/lib/identity/software-keys";
import { loadLockPrefs, defaultLockPrefs, saveLockPrefs } from "@/lib/session/lock-prefs";
import { useFastPinKdf, useRealPinKdf } from "@/lib/test/fast-pin-kdf";
import { MemoryNativeKeyBackend } from "@/lib/test/hardware-keys-stub";

const T = 60_000;
const stub = SecureStore as typeof SecureStore & { __resetSecureStoreStub(): void; __setCanUseBiometricAuthentication(v: boolean): void };
const freshPin = () => `pin-${crypto.randomUUID().slice(0, 10)}#`;
const phone = () => new HardwareKeys({ native: new MemoryNativeKeyBackend("STRONGBOX"), software: new SoftwareKeyBackend(new MemorySecretStorage()), minLevel: "SOFTWARE" });

beforeEach(() => {
  stub.__resetSecureStoreStub();
  __resetBiometricStub();
  stub.__setCanUseBiometricAuthentication(false);
  __setBiometricStub({ hasHardware: false, enrolled: false, level: SecurityLevel.NONE });
  setPinKdfCalibrationClockForTests(() => 0);
  useFastPinKdf();
});
afterEach(() => {
  useRealPinKdf();
  resetPinKdfStateForTests();
});

describe("a stale unlock is discarded (round 5)", () => {
  it("lock while the PIN is being checked: the unlock fails as cancelled and nothing stays cached", async () => {
    const kek = new KekManager({ hardwareKeys: phone() });
    const pin = freshPin();
    await kek.createKek(pin);
    kek.clearCachedPassphrase();

    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let inKdf!: () => void;
    const reached = new Promise<void>((r) => (inKdf = r));
    const { hmac } = await import("@noble/hashes/hmac.js");
    const { sha256 } = await import("@noble/hashes/sha2.js");
    setPinArgon2DeriveForTests(async (pw, salt, p) => {
      inKdf();
      await gate;
      return hmac(sha256, new Uint8Array([...salt, ...new TextEncoder().encode(`${p.m}:${p.t}:${p.p}`)]), pw).slice(0, p.dkLen);
    });
    const attempt = kek.getPassphraseForDb({ pin }).catch((e) => e);
    await reached;
    kek.clearCachedPassphrase(); // the app locks right now
    release();
    expect(await attempt).toMatchObject({ code: "USER_CANCEL" });
    expect(kek.hasCachedPassphrase()).toBe(false);

    useFastPinKdf();
    // A fresh unlock after that works and counts nothing against the user.
    expect(await kek.getPassphraseForDb({ pin })).toHaveLength(64);
    expect(await kek.getPinAttemptStatus()).toMatchObject({ failedCount: 0 });
  }, T);

  it("an unlock with no lock in between is unaffected; the cache is kept until the next lock", async () => {
    const kek = new KekManager({ hardwareKeys: phone() });
    const pin = freshPin();
    await kek.createKek(pin);
    kek.clearCachedPassphrase();
    const hex = await kek.getPassphraseForDb({ pin });
    expect(await kek.getPassphraseForDb()).toBe(hex);
    expect(kek.hasCachedPassphrase()).toBe(true);
    kek.clearCachedPassphrase();
    expect(kek.hasCachedPassphrase()).toBe(false);
  }, T);

  it("lock during the fingerprint unlock: discarded the same way", async () => {
    stub.__setCanUseBiometricAuthentication(true);
    __setBiometricStub({ hasHardware: true, enrolled: true, level: SecurityLevel.BIOMETRIC_STRONG });
    const kek = new KekManager({ hardwareKeys: phone() });
    const pin = freshPin();
    await kek.createKek(pin, { biometric: true });
    kek.clearCachedPassphrase();
    expect(await kek.getLockMode()).toBe("pin_biometric");
    const attempt = kek.getPassphraseForDb();
    kek.clearCachedPassphrase(); // locked before the prompt result is used
    expect(await attempt.catch((e) => e)).toMatchObject({ code: "USER_CANCEL" });
    expect(kek.hasCachedPassphrase()).toBe(false);
    expect(await kek.getPassphraseForDb()).toHaveLength(64);
  }, T);
});

describe("auto-lock settings and wipes", () => {
  it("a wipe resets the auto-lock settings to the defaults", async () => {
    const kek = new KekManager({ hardwareKeys: phone() });
    await kek.createKek(freshPin());
    await saveLockPrefs({ timeoutMs: 900_000, idleMs: 900_000, hideInSwitcher: false, screenSecurity: false });
    await kek.wipeKek();
    expect(await loadLockPrefs(defaultLockPrefs("android"))).toEqual(defaultLockPrefs("android"));
  }, T);
});
