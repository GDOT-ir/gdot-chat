/**
 * Phase 2 round 4 (E2E, KekManager over the SecureStore stub, a hardware-key stub and an injected
 * monotonic clock): the duress PIN. The record is always there (random until set, same size),
 * setting needs the real PIN and a different duress PIN, the duress PIN wipes silently through
 * the same path as the attempt limit without counting as a wrong PIN, it survives a PIN change,
 * a new PIN equal to it voids it, and the fingerprint shortcut never triggers it. Fresh store,
 * hardware, PINs and clock per test; fast stand-in KDF.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as SecureStore from "expo-secure-store";
import { __resetBiometricStub, __setBiometricStub, SecurityLevel } from "expo-local-authentication";

import { resetPinKdfStateForTests, setPinKdfCalibrationClockForTests } from "@/lib/crypto/pin-kek";
import { lockoutDelayForFailures, type LockoutTime } from "@/lib/crypto/pin-lockout";
import {
  SECURE_STORE_DURESS_KEY,
  SECURE_STORE_KEK_KEY,
  SECURE_STORE_KEK_MODE_KEY,
  SECURE_STORE_LOCAL_KEY_ENVELOPE_KEY,
  SECURE_STORE_PIN_ATTEMPT_LIMIT_KEY,
  SECURE_STORE_PIN_LOCKOUT_KEY,
} from "@/lib/db/constants";
import { KekManager, type SilentWipeReason } from "@/lib/db/kek-manager";
import { LOCAL_KEY_WRAP_ALIAS } from "@/lib/db/local-key-envelope";
import { HardwareKeys } from "@/lib/identity/hardware-keys";
import { MemorySecretStorage, SoftwareKeyBackend } from "@/lib/identity/software-keys";
import { useFastPinKdf, useRealPinKdf } from "@/lib/test/fast-pin-kdf";
import { MemoryNativeKeyBackend } from "@/lib/test/hardware-keys-stub";

const T = 60_000;
const stub = SecureStore as typeof SecureStore & { __resetSecureStoreStub(): void; __setCanUseBiometricAuthentication(v: boolean): void };
const freshPin = () => `pin-${crypto.randomUUID().slice(0, 10)}#`;
const get = (k: string) => SecureStore.getItemAsync(k);

function fingerprint(on: boolean) {
  stub.__setCanUseBiometricAuthentication(on);
  __setBiometricStub(on ? { hasHardware: true, enrolled: true, level: SecurityLevel.BIOMETRIC_STRONG } : { hasHardware: false, enrolled: false, level: SecurityLevel.NONE });
}

function phone() {
  const native = new MemoryNativeKeyBackend("STRONGBOX");
  const keys = new HardwareKeys({ native, software: new SoftwareKeyBackend(new MemorySecretStorage()), minLevel: "SOFTWARE" });
  const clock: { t: LockoutTime } = { t: { mono: 2_000_000 + Math.floor(Math.random() * 1e6), bootId: `boot-${crypto.randomUUID()}` } };
  const kek = () => new KekManager({ hardwareKeys: keys, clock: () => clock.t });
  const advance = (ms: number) => (clock.t = { ...clock.t, mono: clock.t.mono + ms });
  return { native, keys, clock, kek, advance };
}

/** A locked phone with an app PIN and a duress PIN; the wipe handler records its reasons. */
async function withDuress() {
  const p = phone();
  const pin = freshPin();
  const duressPin = freshPin();
  const kek = p.kek();
  await kek.createKek(pin);
  const original = await kek.getPassphraseForDb();
  await kek.setDuressPin(pin, duressPin);
  kek.clearCachedPassphrase();
  const reasons: SilentWipeReason[] = [];
  kek.setAttemptLimitHandler(async (r) => void reasons.push(r));
  return { ...p, pin, duressPin, kekm: kek, original, reasons };
}

beforeEach(() => {
  stub.__resetSecureStoreStub();
  __resetBiometricStub();
  fingerprint(false);
  setPinKdfCalibrationClockForTests(() => 0);
  useFastPinKdf();
});
afterEach(() => {
  useRealPinKdf();
  resetPinKdfStateForTests();
});

describe("duress PIN end to end (round 4)", () => {
  it("a record is always stored, the same size with or without a duress PIN; removing it writes a new random one", async () => {
    const p = phone();
    const pin = freshPin();
    const kek = p.kek();
    await kek.createKek(pin);
    const dummy = await get(SECURE_STORE_DURESS_KEY);
    expect(dummy).not.toBeNull();
    await kek.setDuressPin(pin, freshPin());
    const real = await get(SECURE_STORE_DURESS_KEY);
    expect(real).not.toBe(dummy);
    expect(real!.length).toBe(dummy!.length);
    await kek.removeDuressPin(pin);
    const again = await get(SECURE_STORE_DURESS_KEY);
    expect(again!.length).toBe(dummy!.length);
    expect(again).not.toBe(real);
    expect(again).not.toBe(dummy);
  }, T);

  it("setting needs the real PIN (counted) and a different duress PIN", async () => {
    const p = phone();
    const pin = freshPin();
    const kek = p.kek();
    await kek.createKek(pin);
    await expect(kek.setDuressPin(pin, pin)).rejects.toMatchObject({ code: "DURESS_PIN_INVALID" });
    await expect(kek.setDuressPin(freshPin(), freshPin())).rejects.toMatchObject({ code: "AUTH_FAILED" });
    expect(await kek.getPinAttemptStatus()).toMatchObject({ failedCount: 1 });
    await expect(kek.setDuressPin(pin, "short")).rejects.toMatchObject({ code: "PIN_INVALID" });
    await kek.setDuressPin(pin, freshPin());
    expect(await kek.getPinAttemptStatus()).toMatchObject({ failedCount: 0 });
  }, T);

  it("the duress PIN wipes everything silently via the shared path (handler once, reason duress)", async () => {
    const s = await withDuress();
    const seenEnvelope: (string | null)[] = [];
    s.kekm.setAttemptLimitHandler(async (r) => {
      s.reasons.push(r);
      seenEnvelope.push(await get(SECURE_STORE_LOCAL_KEY_ENVELOPE_KEY));
    });
    await expect(s.kekm.getPassphraseForDb({ pin: s.duressPin })).rejects.toMatchObject({ code: "SILENT_WIPE" });
    expect(s.reasons).toEqual(["duress"]);
    expect(seenEnvelope).toEqual([null]); // the key was gone before the handler ran
    for (const k of [SECURE_STORE_LOCAL_KEY_ENVELOPE_KEY, SECURE_STORE_DURESS_KEY, SECURE_STORE_PIN_LOCKOUT_KEY, SECURE_STORE_KEK_MODE_KEY, SECURE_STORE_KEK_KEY, SECURE_STORE_PIN_ATTEMPT_LIMIT_KEY]) {
      expect(await get(k)).toBeNull();
    }
    expect(s.native.aliases).not.toContain(LOCAL_KEY_WRAP_ALIAS);
    expect(await s.kekm.getLockMode()).toBe("none");
    await expect(s.kekm.getPassphraseForDb({ pin: s.pin })).rejects.toMatchObject({ code: "KEK_MISSING" });
  }, T);

  it("duress is not a wrong PIN: after 4 wrong PINs with limit 5 it is still the duress path, not the limit", async () => {
    const s = await withDuress();
    const kek = s.kek();
    kek.setAttemptLimitHandler(async (r) => void s.reasons.push(r));
    await kek.getPassphraseForDb({ pin: s.pin });
    await kek.setPinAttemptLimit(5);
    kek.clearCachedPassphrase();
    for (let i = 1; i <= 4; i++) await expect(kek.getPassphraseForDb({ pin: freshPin() })).rejects.toMatchObject({ code: "AUTH_FAILED" });
    expect(await kek.getPinAttemptStatus()).toMatchObject({ failedCount: 4, attemptsLeft: 1 });
    await expect(kek.getPassphraseForDb({ pin: s.duressPin })).rejects.toMatchObject({ code: "SILENT_WIPE" });
    expect(s.reasons).toEqual(["duress"]);
  }, T);

  it("during a wrong-PIN delay the duress PIN is refused exactly like the real one", async () => {
    const s = await withDuress();
    for (let i = 1; i <= 4; i++) await expect(s.kekm.getPassphraseForDb({ pin: freshPin() })).rejects.toBeTruthy();
    await expect(s.kekm.getPassphraseForDb({ pin: freshPin() })).rejects.toMatchObject({ code: "LOCKOUT" });
    const real = await s.kekm.getPassphraseForDb({ pin: s.pin }).catch((e) => e);
    const duress = await s.kekm.getPassphraseForDb({ pin: s.duressPin }).catch((e) => e);
    expect([real.code, duress.code]).toEqual(["LOCKOUT", "LOCKOUT"]);
    expect(real.message).toBe(duress.message);
    expect(s.reasons).toEqual([]);
    s.advance(lockoutDelayForFailures(5));
    expect(await s.kekm.getPassphraseForDb({ pin: s.pin })).toBe(s.original);
  }, T);

  it("the real PIN still unlocks normally and the record stays; a PIN change keeps the duress PIN working", async () => {
    const s = await withDuress();
    const before = await get(SECURE_STORE_DURESS_KEY);
    expect(await s.kekm.getPassphraseForDb({ pin: s.pin })).toBe(s.original);
    expect(await get(SECURE_STORE_DURESS_KEY)).toBe(before);
    const newPin = freshPin();
    await s.kekm.changePin(s.pin, newPin);
    s.kekm.clearCachedPassphrase();
    expect(await s.kekm.getPassphraseForDb({ pin: newPin })).toBe(s.original);
    s.kekm.clearCachedPassphrase();
    await expect(s.kekm.getPassphraseForDb({ pin: s.duressPin })).rejects.toMatchObject({ code: "SILENT_WIPE" });
    expect(s.reasons).toEqual(["duress"]);
  }, T);

  it("changing the app PIN TO the duress PIN voids the duress PIN (no wipe later)", async () => {
    const s = await withDuress();
    await s.kekm.changePin(s.pin, s.duressPin);
    s.kekm.clearCachedPassphrase();
    expect(await s.kekm.getPassphraseForDb({ pin: s.duressPin })).toBe(s.original);
    expect(s.reasons).toEqual([]);
  }, T);

  it("typing the duress PIN as the 'app PIN' in Settings also wipes", async () => {
    const s = await withDuress();
    await s.kekm.getPassphraseForDb({ pin: s.pin });
    await expect(s.kekm.setDuressPin(s.duressPin, freshPin())).rejects.toMatchObject({ code: "SILENT_WIPE" });
    expect(s.reasons).toEqual(["duress"]);
    expect(await s.kekm.hasKek()).toBe(false);
  }, T);

  it("the fingerprint shortcut never triggers duress", async () => {
    fingerprint(true);
    const p = phone();
    const pin = freshPin();
    const kek = p.kek();
    await kek.createKek(pin, { biometric: true });
    const original = await kek.getPassphraseForDb();
    await kek.setDuressPin(pin, freshPin());
    kek.clearCachedPassphrase();
    const reasons: SilentWipeReason[] = [];
    kek.setAttemptLimitHandler(async (r) => void reasons.push(r));
    expect(await kek.getLockMode()).toBe("pin_biometric");
    expect(await kek.getPassphraseForDb()).toBe(original);
    expect(reasons).toEqual([]);
    expect(await kek.hasKek()).toBe(true);
  }, T);

  it("an install from before round 4 gets a random record on its next PIN unlock", async () => {
    const p = phone();
    const pin = freshPin();
    const kek = p.kek();
    await kek.createKek(pin);
    await SecureStore.deleteItemAsync(SECURE_STORE_DURESS_KEY);
    kek.clearCachedPassphrase();
    await kek.getPassphraseForDb({ pin });
    expect(await get(SECURE_STORE_DURESS_KEY)).not.toBeNull();
  }, T);
});
