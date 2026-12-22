/**
 * Phase 2 round 2 (E2E, KekManager over the SecureStore stub, a hardware-key stub and the real
 * KDF paths): the DB key is sealed by this phone's hardware key + the app PIN; the fingerprint
 * shortcut stores P (never K); PIN change, biometric reset, old blobs and copied storage.
 * Fresh store, hardware stub, PIN and key per test.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as SecureStore from "expo-secure-store";
import { __resetBiometricStub, __setBiometricStub, SecurityLevel } from "expo-local-authentication";

import {
  PIN_SCRYPT,
  resetPinKdfStateForTests,
  serializePinWrappedKek,
  setPinKdfCalibrationClockForTests,
  wrapKekWithPin,
} from "@/lib/crypto/pin-kek";
import {
  SECURE_STORE_KEK_BIO_FORMAT_KEY,
  SECURE_STORE_KEK_KEY,
  SECURE_STORE_KEK_MODE_KEY,
  SECURE_STORE_KEK_PRESENT_KEY,
  SECURE_STORE_LOCAL_KEY_ENVELOPE_KEY,
  SECURE_STORE_PIN_LOCKOUT_KEY,
  SECURE_STORE_PIN_WRAPPED_KEK_KEY,
} from "@/lib/db/constants";
import { KekManager } from "@/lib/db/kek-manager";
import { LOCAL_KEY_WRAP_ALIAS, parseLocalKeyEnvelope } from "@/lib/db/local-key-envelope";
import { bytesToHex } from "@/lib/db/sql-utils";
import { HardwareKeys } from "@/lib/identity/hardware-keys";
import { MemorySecretStorage, SoftwareKeyBackend } from "@/lib/identity/software-keys";
import { MemoryNativeKeyBackend } from "@/lib/test/hardware-keys-stub";

const T = 120_000;
const stub = SecureStore as typeof SecureStore & {
  __resetSecureStoreStub(): void;
  __setCanUseBiometricAuthentication(v: boolean): void;
  __failNextGet(key: string, e: Error): void;
  __clearCallLog?: () => void;
  __getGetCalls(): { key: string; options?: { requireAuthentication?: boolean } }[];
};
const ALL_KEYS = [
  SECURE_STORE_KEK_KEY,
  SECURE_STORE_KEK_MODE_KEY,
  SECURE_STORE_KEK_PRESENT_KEY,
  SECURE_STORE_KEK_BIO_FORMAT_KEY,
  SECURE_STORE_LOCAL_KEY_ENVELOPE_KEY,
  SECURE_STORE_PIN_LOCKOUT_KEY,
  SECURE_STORE_PIN_WRAPPED_KEK_KEY,
];
const freshPin = () => `pin-${crypto.randomUUID().slice(0, 10)}&`;
const get = (k: string) => SecureStore.getItemAsync(k);

function newHardware(opts: { hardware?: boolean } = {}) {
  const native = opts.hardware === false ? null : new MemoryNativeKeyBackend("STRONGBOX");
  return { native, keys: new HardwareKeys({ native, software: new SoftwareKeyBackend(new MemorySecretStorage()), minLevel: "SOFTWARE" }) };
}

function fingerprint(on: boolean) {
  stub.__setCanUseBiometricAuthentication(on);
  __setBiometricStub(
    on ? { hasHardware: true, enrolled: true, level: SecurityLevel.BIOMETRIC_STRONG } : { hasHardware: false, enrolled: false, level: SecurityLevel.NONE },
  );
}

beforeEach(() => {
  stub.__resetSecureStoreStub();
  __resetBiometricStub();
  fingerprint(true);
  setPinKdfCalibrationClockForTests(() => 0);
});
afterEach(() => resetPinKdfStateForTests());

describe("KekManager + hardware-bound envelope (round 2)", () => {
  it("register → lock → PIN unlock → restart → fingerprint unlock: same key; the fingerprint copy is P, never K", async () => {
    const hw = newHardware();
    const pin = freshPin();
    const a = new KekManager({ hardwareKeys: hw.keys });
    expect(await a.createKek(pin, { biometric: true })).toEqual({ biometricEnabled: true });
    const passphrase = await a.getPassphraseForDb();
    a.clearCachedPassphrase(); // lock

    expect(await a.getPassphraseForDb({ pin })).toBe(passphrase);
    const restarted = new KekManager({ hardwareKeys: hw.keys });
    expect(await restarted.getLockMode()).toBe("pin_biometric");
    expect(await restarted.getPassphraseForDb()).toBe(passphrase);

    const copy = (await get(SECURE_STORE_KEK_KEY))!;
    expect(copy.startsWith("p1:")).toBe(true);
    expect(copy).not.toContain(passphrase);
    expect(await get(SECURE_STORE_PIN_WRAPPED_KEK_KEY)).toBeNull();
    const env = (await get(SECURE_STORE_LOCAL_KEY_ENVELOPE_KEY))!;
    expect(env).not.toContain(passphrase);
    expect(hw.native!.aliases).toContain(LOCAL_KEY_WRAP_ALIAS);
    expect(await restarted.getLocalKeyProtection()).toBe("hardware");
  }, T);

  it("PIN change: same key, only K re-wrapped (same H), old PIN refused, fingerprint copy renewed", async () => {
    const hw = newHardware();
    const oldPin = freshPin();
    const newPin = freshPin();
    const kek = new KekManager({ hardwareKeys: hw.keys });
    await kek.createKek(oldPin, { biometric: true });
    const passphrase = await kek.getPassphraseForDb();
    const before = parseLocalKeyEnvelope((await get(SECURE_STORE_LOCAL_KEY_ENVELOPE_KEY))!);
    const oldCopy = await get(SECURE_STORE_KEK_KEY);

    await expect(kek.changePin(freshPin(), newPin)).rejects.toMatchObject({ code: "AUTH_FAILED" });
    expect(kek.hasCachedPassphrase()).toBe(true); // a wrong old PIN does not lock the session
    expect(await kek.changePin(oldPin, newPin)).toEqual({ biometricEnabled: true });
    const after = parseLocalKeyEnvelope((await get(SECURE_STORE_LOCAL_KEY_ENVELOPE_KEY))!);
    expect(after.hB64).toBe(before.hB64);
    expect(after.ciphertextB64).not.toBe(before.ciphertextB64);
    expect(await get(SECURE_STORE_KEK_KEY)).not.toBe(oldCopy);

    const fresh = new KekManager({ hardwareKeys: hw.keys });
    await expect(fresh.getPassphraseForDb({ pin: oldPin })).rejects.toMatchObject({ code: "AUTH_FAILED" });
    expect(await new KekManager({ hardwareKeys: hw.keys }).getPassphraseForDb({ pin: newPin })).toBe(passphrase);
    expect(await new KekManager({ hardwareKeys: hw.keys }).getPassphraseForDb()).toBe(passphrase);
  }, T);

  it("PIN change while the fingerprint copy cannot be renewed turns the shortcut off; the new PIN works", async () => {
    const hw = newHardware();
    const oldPin = freshPin();
    const newPin = freshPin();
    const kek = new KekManager({ hardwareKeys: hw.keys });
    await kek.createKek(oldPin, { biometric: true });
    const passphrase = await kek.getPassphraseForDb();
    fingerprint(false);
    expect(await kek.changePin(oldPin, newPin)).toEqual({ biometricEnabled: false });
    expect(await kek.getLockMode()).toBe("pin");
    expect(await get(SECURE_STORE_KEK_KEY)).toBeNull();
    expect(await new KekManager({ hardwareKeys: hw.keys }).getPassphraseForDb({ pin: newPin })).toBe(passphrase);
  }, T);

  it("fingerprint toggle off/on keeps the PIN working and needs an unlocked session", async () => {
    const hw = newHardware();
    const pin = freshPin();
    const kek = new KekManager({ hardwareKeys: hw.keys });
    await kek.createKek(pin);
    const passphrase = await kek.getPassphraseForDb();
    await kek.enableBiometric();
    expect(await kek.getLockMode()).toBe("pin_biometric");
    await kek.disableBiometric();
    expect(await kek.getLockMode()).toBe("pin");
    expect(await get(SECURE_STORE_KEK_KEY)).toBeNull();
    kek.clearCachedPassphrase();
    await expect(kek.enableBiometric()).rejects.toMatchObject({ code: "KEK_MISSING" });
    expect(await kek.getPassphraseForDb({ pin })).toBe(passphrase);
    await kek.enableBiometric(); // P cached by the PIN unlock
    kek.clearCachedPassphrase();
    expect(await kek.getPassphraseForDb()).toBe(passphrase);
  }, T);

  it("an invalidated fingerprint key falls back to the PIN (BIOMETRIC_RESET, shortcut off)", async () => {
    const hw = newHardware();
    const pin = freshPin();
    const kek = new KekManager({ hardwareKeys: hw.keys });
    await kek.createKek(pin, { biometric: true });
    const passphrase = await kek.getPassphraseForDb();
    kek.clearCachedPassphrase();
    stub.__failNextGet(SECURE_STORE_KEK_KEY, new Error("android.security.keystore.KeyPermanentlyInvalidatedException: Key permanently invalidated"));
    await expect(kek.getPassphraseForDb()).rejects.toMatchObject({ code: "BIOMETRIC_RESET" });
    expect(await kek.getLockMode()).toBe("pin");
    expect(await kek.getPassphraseForDb({ pin })).toBe(passphrase);

    // A stale copy (P from an older PIN) is handled the same way.
    await kek.enableBiometric();
    kek.clearCachedPassphrase();
    await SecureStore.setItemAsync(SECURE_STORE_KEK_KEY, `p1:${bytesToHex(crypto.getRandomValues(new Uint8Array(32)))}`);
    await expect(kek.getPassphraseForDb()).rejects.toMatchObject({ code: "BIOMETRIC_RESET" });
    expect(await kek.getLockMode()).toBe("pin");
    expect(await kek.getPassphraseForDb({ pin })).toBe(passphrase);
  }, T);

  it("envelope + old fingerprint copy of K: the copy is never read; one PIN unlock upgrades the shortcut (same key)", async () => {
    const hw = newHardware();
    const pin = freshPin();
    const setup = new KekManager({ hardwareKeys: hw.keys });
    await setup.createKek(pin);
    const passphrase = await setup.getPassphraseForDb();
    setup.clearCachedPassphrase();

    // Simulate a legacy fingerprint copy holding K itself (no bio format marker).
    await SecureStore.setItemAsync(SECURE_STORE_KEK_KEY, passphrase, { requireAuthentication: true });
    await SecureStore.setItemAsync(SECURE_STORE_KEK_PRESENT_KEY, "1");
    await SecureStore.deleteItemAsync(SECURE_STORE_KEK_BIO_FORMAT_KEY);
    await SecureStore.setItemAsync(SECURE_STORE_KEK_MODE_KEY, "pin_biometric");

    const kek = new KekManager({ hardwareKeys: hw.keys });
    stub.__clearCallLog?.();
    await expect(kek.getPassphraseForDb()).rejects.toMatchObject({ code: "PIN_UPGRADE_REQUIRED" });
    expect(stub.__getGetCalls().some((c) => c.key === SECURE_STORE_KEK_KEY)).toBe(false);

    expect(await kek.getPassphraseForDb({ pin })).toBe(passphrase);
    expect(await get(SECURE_STORE_LOCAL_KEY_ENVELOPE_KEY)).not.toBeNull();
    expect((await get(SECURE_STORE_KEK_KEY))!.startsWith("p1:")).toBe(true);
    expect(await get(SECURE_STORE_KEK_BIO_FORMAT_KEY)).toBe("p1");
    expect(await new KekManager({ hardwareKeys: hw.keys }).getPassphraseForDb()).toBe(passphrase);
  }, T);

  it("P2-20: old PIN-only blob + old fingerprint copy of K (no envelope) is refused without reading K or unlocking", async () => {
    const hw = newHardware();
    const pin = freshPin();
    const passphrase = bytesToHex(crypto.getRandomValues(new Uint8Array(32)));
    await SecureStore.setItemAsync(SECURE_STORE_PIN_WRAPPED_KEK_KEY, serializePinWrappedKek(await wrapKekWithPin(passphrase, pin, PIN_SCRYPT)));
    await SecureStore.setItemAsync(SECURE_STORE_KEK_KEY, passphrase, { requireAuthentication: true });
    await SecureStore.setItemAsync(SECURE_STORE_KEK_PRESENT_KEY, "1");
    await SecureStore.setItemAsync(SECURE_STORE_KEK_MODE_KEY, "pin_biometric");

    const kek = new KekManager({ hardwareKeys: hw.keys });
    stub.__clearCallLog?.();
    await expect(kek.getPassphraseForDb()).rejects.toMatchObject({ code: "PIN_UPGRADE_REQUIRED" });
    expect(stub.__getGetCalls().some((c) => c.key === SECURE_STORE_KEK_KEY)).toBe(false);

    await expect(kek.getPassphraseForDb({ pin })).rejects.toMatchObject({
      code: "DEVICE_KEY_GONE",
      detail: "LEGACY_PIN_BLOB",
    });
    expect(await get(SECURE_STORE_LOCAL_KEY_ENVELOPE_KEY)).toBeNull();
  }, T);

  it("SEC-09: legacy fingerprint-only install (no PIN envelope) fails closed and is never unlocked", async () => {
    const hw = newHardware();
    const passphrase = bytesToHex(crypto.getRandomValues(new Uint8Array(32)));
    await SecureStore.setItemAsync(SECURE_STORE_KEK_KEY, passphrase, { requireAuthentication: true });
    await SecureStore.setItemAsync(SECURE_STORE_KEK_PRESENT_KEY, "1");
    const kek = new KekManager({ hardwareKeys: hw.keys });
    expect(await kek.getLockMode()).toBe("none");
    await expect(kek.getPassphraseForDb()).rejects.toMatchObject({ code: "KEK_MISSING" });
    await expect(kek.getPassphraseForDb({ pin: freshPin() })).rejects.toMatchObject({ code: "KEK_MISSING" });
    expect(kek.hasCachedPassphrase()).toBe(false);
  }, T);

  it("this phone's secure key gone → DEVICE_KEY_GONE for PIN and fingerprint; not counted as a wrong PIN", async () => {
    const hw = newHardware();
    const pin = freshPin();
    const kek = new KekManager({ hardwareKeys: hw.keys });
    await kek.createKek(pin, { biometric: true });
    kek.clearCachedPassphrase();
    hw.native!.invalidate(LOCAL_KEY_WRAP_ALIAS); // e.g. the screen lock was removed
    await expect(kek.getPassphraseForDb({ pin })).rejects.toMatchObject({ code: "DEVICE_KEY_GONE" });
    await expect(kek.getPassphraseForDb({ pin })).rejects.toMatchObject({ code: "DEVICE_KEY_GONE" });
    expect(JSON.parse((await get(SECURE_STORE_PIN_LOCKOUT_KEY))!)).toMatchObject({ failedCount: 0 });
    await expect(kek.getPassphraseForDb()).rejects.toMatchObject({ code: "DEVICE_KEY_GONE" });
  }, T);

  it("copy-the-storage: the same SecureStore bytes with another phone's hardware cannot unlock, even with the right PIN", async () => {
    const mine = newHardware();
    const pin = freshPin();
    await new KekManager({ hardwareKeys: mine.keys }).createKek(pin, { biometric: true });
    const copied = new Map<string, string | null>();
    for (const k of ALL_KEYS) copied.set(k, await get(k));

    stub.__resetSecureStoreStub();
    fingerprint(true);
    for (const [k, v] of copied) if (v !== null) await SecureStore.setItemAsync(k, v);
    const thief = newHardware();
    await thief.keys.ensureWrapKey(LOCAL_KEY_WRAP_ALIAS); // the thief's own key under the same alias
    const other = new KekManager({ hardwareKeys: thief.keys });
    await expect(other.getPassphraseForDb({ pin })).rejects.toMatchObject({ code: "DEVICE_KEY_GONE" });
    await expect(other.getPassphraseForDb()).rejects.toMatchObject({ code: "DEVICE_KEY_GONE" });
    // The real phone still opens it.
    expect(await new KekManager({ hardwareKeys: mine.keys }).getPassphraseForDb({ pin })).toHaveLength(64);
  }, T);

  it("wipeKek removes the envelope, the fingerprint copy and the hardware key holding H", async () => {
    const hw = newHardware();
    const kek = new KekManager({ hardwareKeys: hw.keys });
    await kek.createKek(freshPin(), { biometric: true });
    await kek.wipeKek();
    for (const k of ALL_KEYS) expect(await get(k)).toBeNull();
    expect(hw.native!.aliases).not.toContain(LOCAL_KEY_WRAP_ALIAS);
    expect(await kek.getLockMode()).toBe("none");
  }, T);

  it("a phone without secure hardware seals H in software and reports weaker protection", async () => {
    const hw = newHardware({ hardware: false });
    const pin = freshPin();
    const kek = new KekManager({ hardwareKeys: hw.keys });
    await kek.createKek(pin);
    expect(await kek.getLocalKeyProtection()).toBe("software");
    const passphrase = await kek.getPassphraseForDb();
    kek.clearCachedPassphrase();
    expect(await kek.getPassphraseForDb({ pin })).toBe(passphrase);
  }, T);
});
