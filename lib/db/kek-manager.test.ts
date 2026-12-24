import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as SecureStore from "expo-secure-store";
import {
  __resetBiometricStub,
  __setBiometricStub,
  __getAuthenticateCallCount,
  SecurityLevel,
} from "expo-local-authentication";

import { KekManager } from "@/lib/db/kek-manager";
import { useFastPinKdf as enableFastPinKdf, useRealPinKdf as restoreRealPinKdf } from "@/lib/test/fast-pin-kdf";
import {
  SECURE_STORE_KEK_KEY,
  SECURE_STORE_KEK_MODE_KEY,
  SECURE_STORE_KEK_PRESENT_KEY,
  SECURE_STORE_LOCAL_KEY_ENVELOPE_KEY,
  SECURE_STORE_PIN_LOCKOUT_KEY,
  SECURE_STORE_PIN_WRAPPED_KEK_KEY,
} from "@/lib/db/constants";

function setSecureStoreBiometric(value: boolean) {
  (
    SecureStore as { __setCanUseBiometricAuthentication?: (v: boolean) => void }
  ).__setCanUseBiometricAuthentication?.(value);
}

type StoreCall = { key: string; options?: { requireAuthentication?: boolean } };
const store = SecureStore as unknown as {
  __clearCallLog?: () => void;
  __getGetCalls?: () => StoreCall[];
  __getSetCalls?: () => StoreCall[];
};
/** A fresh valid PIN per call (≥ 8 characters) so tests never share secrets. */
const freshPin = () => `pin-${crypto.randomUUID().slice(0, 8)}!!`;
const authReads = () =>
  (store.__getGetCalls?.() ?? []).filter((c) => c.key === SECURE_STORE_KEK_KEY && c.options?.requireAuthentication === true);

function resetAll() {
  (SecureStore as { __resetSecureStoreStub?: () => void }).__resetSecureStoreStub?.();
  __resetBiometricStub();
  enableFastPinKdf();
}

afterEach(() => {
  restoreRealPinKdf();
});

describe("KekManager biometric unlock prompts", () => {
  beforeEach(() => {
    resetAll();
    setSecureStoreBiometric(true);
    __setBiometricStub({
      hasHardware: true,
      enrolled: true,
      level: SecurityLevel.BIOMETRIC_STRONG,
    });
  });

  it("unwrap does exactly one SecureStore auth read and zero authenticateAsync", async () => {
    const kek = new KekManager();
    expect(await kek.createKek(freshPin(), { biometric: true })).toEqual({ biometricEnabled: true });
    expect(__getAuthenticateCallCount()).toBe(0);

    const authSets = (
      SecureStore as { __getSetCalls?: () => { key: string; options?: { requireAuthentication?: boolean } }[] }
    ).__getSetCalls?.() ?? [];
    expect(
      authSets.filter(
        (c) => c.key === SECURE_STORE_KEK_KEY && c.options?.requireAuthentication,
      ),
    ).toHaveLength(1);

    kek.clearCachedPassphrase();
    (
      SecureStore as { __clearCallLog?: () => void }
    ).__clearCallLog?.();

    const pass = await kek.getPassphraseForDb();
    expect(pass).toHaveLength(64);
    expect(__getAuthenticateCallCount()).toBe(0);

    const gets =
      (
        SecureStore as {
          __getGetCalls?: () => {
            key: string;
            options?: { requireAuthentication?: boolean };
          }[];
        }
      ).__getGetCalls?.() ?? [];
    const authReads = gets.filter(
      (c) =>
        c.key === SECURE_STORE_KEK_KEY && c.options?.requireAuthentication === true,
    );
    expect(authReads).toHaveLength(1);
  });

  it("hasKek and getLockMode never read the auth-bound KEK key", async () => {
    const kek = new KekManager();
    await kek.createKek(freshPin(), { biometric: true });
    (
      SecureStore as { __clearCallLog?: () => void }
    ).__clearCallLog?.();

    expect(await kek.getLockMode()).toBe("pin_biometric");
    expect(await kek.hasKek()).toBe(true);

    const gets =
      (
        SecureStore as { __getGetCalls?: () => { key: string }[] }
      ).__getGetCalls?.() ?? [];
    expect(gets.some((c) => c.key === SECURE_STORE_KEK_KEY)).toBe(false);
    expect(gets.some((c) => c.key === SECURE_STORE_KEK_MODE_KEY)).toBe(true);
  });

  it("concurrent getPassphraseForDb shares one in-flight auth read", async () => {
    const kek = new KekManager();
    await kek.createKek(freshPin(), { biometric: true });
    kek.clearCachedPassphrase();
    (
      SecureStore as { __clearCallLog?: () => void }
    ).__clearCallLog?.();

    const [a, b, c] = await Promise.all([
      kek.getPassphraseForDb(),
      kek.getPassphraseForDb(),
      kek.getPassphraseForDb(),
    ]);
    expect(a).toBe(b);
    expect(b).toBe(c);

    const gets =
      (
        SecureStore as {
          __getGetCalls?: () => {
            key: string;
            options?: { requireAuthentication?: boolean };
          }[];
        }
      ).__getGetCalls?.() ?? [];
    const authReads = gets.filter(
      (c) =>
        c.key === SECURE_STORE_KEK_KEY && c.options?.requireAuthentication === true,
    );
    expect(authReads).toHaveLength(1);
  });

  it("clearCachedPassphrase forces a new auth read", async () => {
    const kek = new KekManager();
    await kek.createKek(freshPin(), { biometric: true });
    await kek.getPassphraseForDb();
    kek.clearCachedPassphrase();
    (
      SecureStore as { __clearCallLog?: () => void }
    ).__clearCallLog?.();
    await kek.getPassphraseForDb();
    const gets =
      (
        SecureStore as {
          __getGetCalls?: () => {
            key: string;
            options?: { requireAuthentication?: boolean };
          }[];
        }
      ).__getGetCalls?.() ?? [];
    expect(
      gets.filter(
        (c) =>
          c.key === SECURE_STORE_KEK_KEY &&
          c.options?.requireAuthentication === true,
      ),
    ).toHaveLength(1);
  });

  it("SEC-09: a bare legacy present marker fails closed (no lock mode, no key read)", async () => {
    await SecureStore.setItemAsync(SECURE_STORE_KEK_PRESENT_KEY, "1");
    await SecureStore.setItemAsync(SECURE_STORE_KEK_KEY, "ab".repeat(32), {
      requireAuthentication: true,
    });
    (
      SecureStore as { __clearCallLog?: () => void }
    ).__clearCallLog?.();

    const kek = new KekManager();
    expect(await kek.getLockMode()).toBe("none");
    expect(await kek.hasKek()).toBe(false);
    await expect(kek.getPassphraseForDb()).rejects.toMatchObject({ code: "KEK_MISSING" });
    const gets =
      (
        SecureStore as { __getGetCalls?: () => { key: string }[] }
      ).__getGetCalls?.() ?? [];
    expect(gets.some((c) => c.key === SECURE_STORE_KEK_KEY)).toBe(false);
  });
});

describe("KekManager pin path cache", () => {
  beforeEach(() => {
    resetAll();
    setSecureStoreBiometric(false);
    __setBiometricStub({ enrolled: false, level: SecurityLevel.NONE });
  });

  it("second getPassphraseForDb uses memory cache (no extra pin unwrap store reads of wrapped blob after cache)", async () => {
    const pin = `pin-${crypto.randomUUID().slice(0, 8)}!!`;
    const kek = new KekManager();
    await kek.createKek(pin);
    (
      SecureStore as { __clearCallLog?: () => void }
    ).__clearCallLog?.();
    const first = await kek.getPassphraseForDb({ pin });
    const getsAfterFirst =
      (
        SecureStore as { __getGetCalls?: () => { key: string }[] }
      ).__getGetCalls?.() ?? [];
    // create already cached passphrase — first get should be cache hit with zero gets
    expect(first).toHaveLength(64);
    expect(
      getsAfterFirst.filter((c) => c.key === SECURE_STORE_LOCAL_KEY_ENVELOPE_KEY || c.key === SECURE_STORE_PIN_WRAPPED_KEK_KEY),
    ).toHaveLength(0);

    kek.clearCachedPassphrase();
    (
      SecureStore as { __clearCallLog?: () => void }
    ).__clearCallLog?.();
    const second = await kek.getPassphraseForDb({ pin });
    expect(second).toBe(first);
  });
});

describe("KekManager round 5: PIN required, fingerprint optional", () => {
  beforeEach(() => {
    resetAll();
    setSecureStoreBiometric(true);
    __setBiometricStub({ hasHardware: true, enrolled: true, level: SecurityLevel.BIOMETRIC_STRONG });
  });

  it("createKek always writes the hardware+PIN envelope; without the fingerprint option the mode is pin", async () => {
    const pin = freshPin();
    const kek = new KekManager();
    expect(await kek.createKek(pin)).toEqual({ biometricEnabled: false });
    expect(await kek.getLockMode()).toBe("pin");
    expect(await SecureStore.getItemAsync(SECURE_STORE_LOCAL_KEY_ENVELOPE_KEY)).not.toBeNull();
    expect(await SecureStore.getItemAsync(SECURE_STORE_PIN_WRAPPED_KEK_KEY)).toBeNull();
    expect(await SecureStore.getItemAsync(SECURE_STORE_KEK_PRESENT_KEY)).toBeNull();
    kek.clearCachedPassphrase();
    await expect(kek.getPassphraseForDb()).rejects.toMatchObject({ code: "PIN_REQUIRED" });
  });

  it("rejects a short PIN before writing anything", async () => {
    const kek = new KekManager();
    await expect(kek.createKek("123")).rejects.toBeTruthy();
    expect(await kek.getLockMode()).toBe("none");
    expect(await kek.hasKek()).toBe(false);
  });

  it("with the fingerprint enabled the PIN still unlocks the same KEK (no biometric prompt)", async () => {
    const pin = freshPin();
    const kek = new KekManager();
    await kek.createKek(pin, { biometric: true });
    const created = await kek.getPassphraseForDb();
    kek.clearCachedPassphrase();
    store.__clearCallLog?.();
    expect(await kek.getPassphraseForDb({ pin })).toBe(created);
    expect(authReads()).toHaveLength(0);
    kek.clearCachedPassphrase();
    expect(await kek.getPassphraseForDb()).toBe(created); // fingerprint shortcut, same KEK
    expect(authReads()).toHaveLength(1);
  });

  it("a wrong PIN fails even when the fingerprint is enabled", async () => {
    const kek = new KekManager();
    await kek.createKek(freshPin(), { biometric: true });
    kek.clearCachedPassphrase();
    await expect(kek.getPassphraseForDb({ pin: freshPin() })).rejects.toBeTruthy();
  });

  it("a fingerprint failure while creating keeps a working PIN-only KEK", async () => {
    setSecureStoreBiometric(false);
    __setBiometricStub({ enrolled: false, level: SecurityLevel.NONE });
    const pin = freshPin();
    const kek = new KekManager();
    expect(await kek.createKek(pin, { biometric: true })).toEqual({ biometricEnabled: false });
    expect(await kek.getLockMode()).toBe("pin");
    expect(await SecureStore.getItemAsync(SECURE_STORE_KEK_PRESENT_KEY)).toBeNull();
    const hex = await kek.getPassphraseForDb();
    kek.clearCachedPassphrase();
    expect(await kek.getPassphraseForDb({ pin })).toBe(hex);
  });

  it("enableBiometric / disableBiometric toggle the shortcut; the PIN keeps working throughout", async () => {
    const pin = freshPin();
    const kek = new KekManager();
    await kek.createKek(pin);
    const hex = await kek.getPassphraseForDb();
    await kek.enableBiometric();
    expect(await kek.getLockMode()).toBe("pin_biometric");
    kek.clearCachedPassphrase();
    expect(await kek.getPassphraseForDb()).toBe(hex);
    await kek.disableBiometric();
    expect(await kek.getLockMode()).toBe("pin");
    kek.clearCachedPassphrase();
    await expect(kek.getPassphraseForDb()).rejects.toMatchObject({ code: "PIN_REQUIRED" });
    expect(await kek.getPassphraseForDb({ pin })).toBe(hex);
  });

  it("enableBiometric needs an unlocked KEK", async () => {
    const kek = new KekManager();
    await kek.createKek(freshPin());
    kek.clearCachedPassphrase();
    await expect(kek.enableBiometric()).rejects.toMatchObject({ code: "KEK_MISSING" });
  });

  it("SEC-09: legacy \"biometric\" mode without a PIN never unlocks (fails closed, with or without a PIN)", async () => {
    await SecureStore.setItemAsync(SECURE_STORE_KEK_KEY, "cd".repeat(32), { requireAuthentication: true });
    await SecureStore.setItemAsync(SECURE_STORE_KEK_MODE_KEY, "biometric");
    await SecureStore.setItemAsync(SECURE_STORE_KEK_PRESENT_KEY, "1");
    const kek = new KekManager();
    expect(await kek.getLockMode()).toBe("none");
    expect(await kek.hasKek()).toBe(false);
    await expect(kek.getPassphraseForDb()).rejects.toMatchObject({ code: "KEK_MISSING" });
    await expect(kek.getPassphraseForDb({ pin: freshPin() })).rejects.toMatchObject({ code: "KEK_MISSING" });
    await expect(kek.confirmPin(freshPin())).rejects.toMatchObject({ code: "PIN_REQUIRED" });
    expect(kek.hasCachedPassphrase()).toBe(false);
    expect("setRequiredPin" in kek).toBe(false);
  });

  it("disableBiometric is refused while no PIN exists (would lock the user out)", async () => {
    await SecureStore.setItemAsync(SECURE_STORE_KEK_KEY, "ef".repeat(32), { requireAuthentication: true });
    await SecureStore.setItemAsync(SECURE_STORE_KEK_MODE_KEY, "biometric");
    const kek = new KekManager();
    await expect(kek.disableBiometric()).rejects.toMatchObject({ code: "PIN_REQUIRED" });
    expect(await kek.getLockMode()).toBe("none");
  });
});

describe("KekManager PIN attempts are counted before the KDF (Phase 2 round 0)", () => {
  beforeEach(() => {
    resetAll();
    setSecureStoreBiometric(false);
    __setBiometricStub({ hasHardware: false, enrolled: false, level: SecurityLevel.NONE });
  });

  const lockout = async () =>
    JSON.parse((await SecureStore.getItemAsync(SECURE_STORE_PIN_LOCKOUT_KEY)) ?? "null") as { failedCount: number; delayMs: number } | null;

  it("the failure is already stored while the KDF runs (app killed mid-KDF still counts)", async () => {
    let now = 50_000_000 + Math.floor(Math.random() * 1_000_000);
    const pin = freshPin();
    const kek = new KekManager({ clock: () => now });
    await kek.createKek(pin);
    kek.clearCachedPassphrase();
    let seenDuringKdf: { failedCount: number } | null = null;
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const { setPinArgon2DeriveForTests } = await import("@/lib/crypto/pin-argon2");
    setPinArgon2DeriveForTests(async () => {
      seenDuringKdf = await lockout();
      await gate; // the "kill" happens here: we read the store before the KDF returns
      return crypto.getRandomValues(new Uint8Array(32));
    });
    try {
      const attempt = kek.getPassphraseForDb({ pin: freshPin() }).catch((e) => e);
      await new Promise((r) => setTimeout(r, 10));
      expect(seenDuringKdf).toMatchObject({ failedCount: 1 });
      release();
      expect(await attempt).toMatchObject({ code: "AUTH_FAILED" });
      // Wrong PINs 2–4 have no delay; the 5th starts a 30 s delay and the next try inside it is
      // refused without running the KDF.
      for (let i = 2; i <= 4; i++) await expect(kek.getPassphraseForDb({ pin: freshPin() })).rejects.toMatchObject({ code: "AUTH_FAILED" });
      await expect(kek.getPassphraseForDb({ pin: freshPin() })).rejects.toMatchObject({ code: "LOCKOUT" });
      expect(await lockout()).toMatchObject({ failedCount: 5, delayMs: 30_000 });
      await expect(kek.getPassphraseForDb({ pin })).rejects.toMatchObject({ code: "LOCKOUT" });
      expect(await lockout()).toMatchObject({ failedCount: 5 });
    } finally {
      enableFastPinKdf();
    }
    now += 30_000;
    await kek.getPassphraseForDb({ pin });
    expect(await lockout()).toMatchObject({ failedCount: 0, delayMs: 0 });
  });

  it("a KDF error that is not a wrong PIN does not count", async () => {
    const pin = freshPin();
    const kek = new KekManager();
    await kek.createKek(pin);
    kek.clearCachedPassphrase();
    const { setPinArgon2DeriveForTests } = await import("@/lib/crypto/pin-argon2");
    const { AppAuthError } = await import("@/lib/auth/app-auth-error");
    setPinArgon2DeriveForTests(async () => {
      throw new AppAuthError("NATIVE_ARGON2_UNAVAILABLE");
    });
    try {
      await expect(kek.getPassphraseForDb({ pin })).rejects.toMatchObject({ code: "NATIVE_ARGON2_UNAVAILABLE" });
    } finally {
      enableFastPinKdf();
    }
    expect((await lockout())?.failedCount ?? 0).toBe(0);
    expect(await kek.getPassphraseForDb({ pin })).toBeTruthy();
  });
});

describe("KekManager SEC-09: zeroizable Uint8Array key cache", () => {
  beforeEach(() => {
    resetAll();
    setSecureStoreBiometric(false);
    __setBiometricStub({ enrolled: false, level: SecurityLevel.NONE });
  });

  type Internals = { cachedKeyBytes: Uint8Array | null; setCachedKey(b: Uint8Array): void };
  const internals = (k: KekManager) => k as unknown as Internals;

  it("caches K as bytes and clearCachedPassphrase zeroes the retained buffer in place", async () => {
    const pin = freshPin();
    const kek = new KekManager();
    await kek.createKek(pin);
    kek.clearCachedPassphrase();
    const hex = await kek.getPassphraseForDb({ pin });
    const buf = internals(kek).cachedKeyBytes;
    expect(buf).toBeInstanceOf(Uint8Array);
    expect(buf!.length).toBe(32);
    expect(bytesToHexForTest(buf!)).toBe(hex);
    expect(kek.hasCachedPassphrase()).toBe(true);

    kek.clearCachedPassphrase();
    expect(buf!.every((b) => b === 0)).toBe(true);
    expect(internals(kek).cachedKeyBytes).toBeNull();
    expect(kek.hasCachedPassphrase()).toBe(false);
    // The same key still unlocks afterwards.
    expect(await kek.getPassphraseForDb({ pin })).toBe(hex);
  });

  it("replacing the cached key zeroes the previous buffer and keeps a defensive copy", () => {
    const kek = new KekManager();
    const first = new Uint8Array(32).fill(0xaa);
    internals(kek).setCachedKey(first);
    const held = internals(kek).cachedKeyBytes!;
    expect(held).not.toBe(first);
    first.fill(0x11); // the caller zeroing/mutating its own buffer does not touch the cache
    expect(held.every((b) => b === 0xaa)).toBe(true);

    internals(kek).setCachedKey(new Uint8Array(32).fill(0xbb));
    expect(held.every((b) => b === 0)).toBe(true);
    expect(internals(kek).cachedKeyBytes!.every((b) => b === 0xbb)).toBe(true);
    kek.clearCachedPassphrase();
  });

  it("wipeKek zeroes the cached key bytes", async () => {
    const kek = new KekManager();
    await kek.createKek(freshPin());
    const buf = internals(kek).cachedKeyBytes!;
    expect(buf.some((b) => b !== 0)).toBe(true);
    await kek.wipeKek();
    expect(buf.every((b) => b === 0)).toBe(true);
    expect(kek.hasCachedPassphrase()).toBe(false);
  });

  it("changePin keeps the same K and still zeroes the old cache buffer", async () => {
    const oldPin = freshPin();
    const newPin = freshPin();
    const kek = new KekManager();
    await kek.createKek(oldPin);
    const hex = await kek.getPassphraseForDb();
    const before = internals(kek).cachedKeyBytes!;
    await kek.changePin(oldPin, newPin);
    expect(before.every((b) => b === 0)).toBe(true);
    kek.clearCachedPassphrase();
    expect(await kek.getPassphraseForDb({ pin: newPin })).toBe(hex);
    kek.clearCachedPassphrase();
    await expect(kek.getPassphraseForDb({ pin: oldPin })).rejects.toMatchObject({ code: "AUTH_FAILED" });
  }, 60_000);
});

function bytesToHexForTest(b: Uint8Array): string {
  return Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
}
