/**
 * Phase 2 round 3 (E2E, KekManager over the SecureStore stub, a hardware-key stub and an injected
 * monotonic clock): the wrong-PIN schedule, delays that survive restarts and reboots and ignore the
 * wall clock, and the wipe on the Nth wrong PIN (handler exactly once, key destroyed first, also
 * offline). Fresh store, hardware, PINs and clock per test; a fast stand-in KDF keeps many
 * attempts quick (the real KDF is covered elsewhere).
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as SecureStore from "expo-secure-store";
import { __resetBiometricStub, __setBiometricStub, SecurityLevel } from "expo-local-authentication";

import { setPinArgon2DeriveForTests } from "@/lib/crypto/pin-argon2";
import { resetPinKdfStateForTests, setPinKdfCalibrationClockForTests } from "@/lib/crypto/pin-kek";
import { lockoutDelayForFailures, type LockoutTime } from "@/lib/crypto/pin-lockout";
import {
  SECURE_STORE_KEK_MODE_KEY,
  SECURE_STORE_LOCAL_KEY_ENVELOPE_KEY,
  SECURE_STORE_PIN_ATTEMPT_LIMIT_KEY,
  SECURE_STORE_PIN_LOCKOUT_KEY,
} from "@/lib/db/constants";
import { KekManager } from "@/lib/db/kek-manager";
import { LOCAL_KEY_WRAP_ALIAS } from "@/lib/db/local-key-envelope";
import { HardwareKeys } from "@/lib/identity/hardware-keys";
import { MemorySecretStorage, SoftwareKeyBackend } from "@/lib/identity/software-keys";
import { useFastPinKdf, useRealPinKdf } from "@/lib/test/fast-pin-kdf";
import { MemoryNativeKeyBackend } from "@/lib/test/hardware-keys-stub";

const T = 60_000;
const freshPin = () => `pin-${crypto.randomUUID().slice(0, 10)}#`;
const lockout = async () => JSON.parse((await SecureStore.getItemAsync(SECURE_STORE_PIN_LOCKOUT_KEY)) ?? "null") as Record<string, unknown> | null;

function phone() {
  const native = new MemoryNativeKeyBackend("STRONGBOX");
  const keys = new HardwareKeys({ native, software: new SoftwareKeyBackend(new MemorySecretStorage()), minLevel: "SOFTWARE" });
  const clock: { t: LockoutTime } = { t: { mono: 1_000_000 + Math.floor(Math.random() * 1e6), bootId: `boot-${crypto.randomUUID()}` } };
  const kek = () => new KekManager({ hardwareKeys: keys, clock: () => clock.t });
  const advance = (ms: number) => (clock.t = { ...clock.t, mono: clock.t.mono + ms });
  const reboot = () => (clock.t = { mono: 1_000 + Math.floor(Math.random() * 1_000), bootId: `boot-${crypto.randomUUID()}` });
  return { native, keys, clock, kek, advance, reboot };
}

/** Wrong PINs until `count` failures are stored, waiting out each delay on the monotonic clock. */
async function wrongPins(p: ReturnType<typeof phone>, kek: KekManager, count: number) {
  for (let i = 1; i <= count; i++) {
    const e = await kek.getPassphraseForDb({ pin: freshPin() }).catch((x) => x);
    expect(e).toMatchObject({ code: lockoutDelayForFailures(i) > 0 ? "LOCKOUT" : "AUTH_FAILED" });
    p.advance(lockoutDelayForFailures(i));
  }
}

beforeEach(() => {
  (SecureStore as { __resetSecureStoreStub?: () => void }).__resetSecureStoreStub?.();
  __resetBiometricStub();
  __setBiometricStub({ hasHardware: false, enrolled: false, level: SecurityLevel.NONE });
  setPinKdfCalibrationClockForTests(() => 0);
  useFastPinKdf();
});
afterEach(() => {
  useRealPinKdf();
  resetPinKdfStateForTests();
});

describe("wrong-PIN delays and wipe end to end (round 3)", () => {
  it("1–4 wrong → no delay, 5th → 30 s; refused tries do not count; the wall clock cannot skip it; right PIN resets", async () => {
    const p = phone();
    const pin = freshPin();
    const kek = p.kek();
    await kek.createKek(pin);
    const original = await kek.getPassphraseForDb();
    kek.clearCachedPassphrase();

    for (let i = 1; i <= 4; i++) await expect(kek.getPassphraseForDb({ pin: freshPin() })).rejects.toMatchObject({ code: "AUTH_FAILED" });
    expect(await kek.getPinAttemptStatus()).toEqual({ failedCount: 4, limit: 10, attemptsLeft: 6, waitMs: 0 });
    await expect(kek.getPassphraseForDb({ pin: freshPin() })).rejects.toMatchObject({ code: "LOCKOUT", message: expect.stringMatching(/30s/) });
    expect(await kek.getPinAttemptStatus()).toMatchObject({ failedCount: 5, attemptsLeft: 5, waitMs: 30_000 });

    // Inside the delay: refused up front, even the right PIN; the count stays 5.
    await expect(kek.getPassphraseForDb({ pin })).rejects.toMatchObject({ code: "LOCKOUT" });
    // Setting the wall clock forward a day does not help: only monotonic time counts.
    const realNow = Date.now;
    Date.now = () => realNow() + 86_400_000;
    try {
      await expect(kek.getPassphraseForDb({ pin })).rejects.toMatchObject({ code: "LOCKOUT" });
    } finally {
      Date.now = realNow;
    }
    expect(await lockout()).toMatchObject({ failedCount: 5 });

    p.advance(30_000);
    expect(await kek.getPassphraseForDb({ pin })).toBe(original);
    expect(await lockout()).toMatchObject({ failedCount: 0, delayMs: 0 });
  }, T);

  it("a delay survives an app restart and a reboot (restarts from the remaining time)", async () => {
    const p = phone();
    const pin = freshPin();
    await p.kek().createKek(pin);
    await wrongPins(p, p.kek(), 5);
    await expect(p.kek().getPassphraseForDb({ pin: freshPin() })).rejects.toMatchObject({ code: "LOCKOUT" }); // 6th → 1 min
    p.advance(20_000);
    await expect(p.kek().getPassphraseForDb({ pin })).rejects.toMatchObject({ code: "LOCKOUT" }); // restart: 40 s left, re-anchored
    p.reboot();
    const afterReboot = p.kek();
    expect((await afterReboot.getPinAttemptStatus()).waitMs).toBe(40_000);
    await expect(afterReboot.getPassphraseForDb({ pin })).rejects.toMatchObject({ code: "LOCKOUT", message: expect.stringMatching(/40s/) });
    p.advance(40_000);
    expect(await afterReboot.getPassphraseForDb({ pin })).toHaveLength(64);
  }, T);

  it("the 10th wrong PIN destroys the key first, then runs the wipe handler exactly once", async () => {
    const p = phone();
    const pin = freshPin();
    const kek = p.kek();
    await kek.createKek(pin);
    kek.clearCachedPassphrase();
    const seenByHandler: (string | null)[] = [];
    let calls = 0;
    kek.setAttemptLimitHandler(async () => {
      calls++;
      seenByHandler.push(await SecureStore.getItemAsync(SECURE_STORE_LOCAL_KEY_ENVELOPE_KEY));
    });
    await wrongPins(p, kek, 8);
    expect(await kek.getPinAttemptStatus()).toMatchObject({ attemptsLeft: 2 });
    await expect(kek.getPassphraseForDb({ pin: freshPin() })).rejects.toMatchObject({ code: "LOCKOUT" }); // 9th
    expect(await kek.getPinAttemptStatus()).toMatchObject({ attemptsLeft: 1 }); // last attempt
    p.advance(lockoutDelayForFailures(9));
    await expect(kek.getPassphraseForDb({ pin: freshPin() })).rejects.toMatchObject({ code: "ATTEMPTS_EXHAUSTED" });
    expect(calls).toBe(1);
    expect(seenByHandler).toEqual([null]); // the envelope was already gone when the handler ran
    expect(await SecureStore.getItemAsync(SECURE_STORE_KEK_MODE_KEY)).toBeNull();
    expect(await lockout()).toBeNull();
    expect(p.native.aliases).not.toContain(LOCAL_KEY_WRAP_ALIAS);
    expect(await kek.getLockMode()).toBe("none");
    await expect(kek.getPassphraseForDb({ pin })).rejects.toMatchObject({ code: "KEK_MISSING" });
  }, T);

  it("limit 5 (Settings, needs an unlocked session): the 5th wrong PIN wipes; offline handler failure still wipes", async () => {
    const p = phone();
    const pin = freshPin();
    const kek = p.kek();
    await kek.createKek(pin);
    await kek.setPinAttemptLimit(5);
    await expect(kek.setPinAttemptLimit(7 as never)).rejects.toBeTruthy();
    kek.clearCachedPassphrase();
    await expect(kek.setPinAttemptLimit(20)).rejects.toMatchObject({ code: "KEK_MISSING" });
    expect(await SecureStore.getItemAsync(SECURE_STORE_PIN_ATTEMPT_LIMIT_KEY)).toBe("5");
    let calls = 0;
    kek.setAttemptLimitHandler(async () => {
      calls++;
      throw new Error("network unreachable");
    });
    await wrongPins(p, kek, 4);
    expect(await kek.getPinAttemptStatus()).toMatchObject({ limit: 5, attemptsLeft: 1 });
    await expect(kek.getPassphraseForDb({ pin: freshPin() })).rejects.toMatchObject({ code: "ATTEMPTS_EXHAUSTED" });
    expect(calls).toBe(1);
    expect(await SecureStore.getItemAsync(SECURE_STORE_LOCAL_KEY_ENVELOPE_KEY)).toBeNull();
  }, T);

  it("no handler wired: the key is still destroyed at the limit", async () => {
    const p = phone();
    const pin = freshPin();
    const kek = p.kek();
    await kek.createKek(pin);
    await kek.setPinAttemptLimit(5);
    kek.clearCachedPassphrase();
    await wrongPins(p, kek, 4);
    await expect(kek.getPassphraseForDb({ pin: freshPin() })).rejects.toMatchObject({ code: "ATTEMPTS_EXHAUSTED" });
    expect(await kek.hasKek()).toBe(false);
  }, T);

  it("killed during the last attempt: the count stays; the next wrong PIN wipes, the right one still unlocks", async () => {
    const p = phone();
    const pin = freshPin();
    const kek = p.kek();
    await kek.createKek(pin);
    const original = await kek.getPassphraseForDb();
    await kek.setPinAttemptLimit(5);
    kek.clearCachedPassphrase();
    await wrongPins(p, kek, 4);
    // 5th attempt "killed" inside the KDF: the failure is already stored.
    let reached!: () => void;
    const inKdf = new Promise<void>((r) => (reached = r));
    setPinArgon2DeriveForTests(() => {
      reached();
      return new Promise<Uint8Array>(() => undefined); // never returns: the app died here
    });
    void kek.getPassphraseForDb({ pin: freshPin() }).catch(() => undefined);
    await inKdf;
    expect(await lockout()).toMatchObject({ failedCount: 5 });
    useFastPinKdf();
    p.advance(lockoutDelayForFailures(5));
    // App restarted: the interrupted attempt gave no answer, so the next one is judged on its own.
    expect(await p.kek().getPassphraseForDb({ pin })).toBe(original);

    // Same situation, but the next PIN is wrong → wipe.
    const again = p.kek();
    expect(await again.getPinAttemptLimit()).toBe(5); // the limit survives restarts
    await SecureStore.setItemAsync(SECURE_STORE_PIN_LOCKOUT_KEY, JSON.stringify({ v: 2, failedCount: 5, delayMs: 0, anchorMono: 0, bootId: p.clock.t.bootId }));
    await expect(again.getPassphraseForDb({ pin: freshPin() })).rejects.toMatchObject({ code: "ATTEMPTS_EXHAUSTED" });
  }, T);

  it("a wrong old PIN in Change PIN counts too, and can trigger the wipe", async () => {
    const p = phone();
    const pin = freshPin();
    const kek = p.kek();
    await kek.createKek(pin);
    await kek.setPinAttemptLimit(5);
    let calls = 0;
    kek.setAttemptLimitHandler(async () => void calls++);
    await expect(kek.changePin(freshPin(), freshPin())).rejects.toMatchObject({ code: "AUTH_FAILED" });
    expect(await kek.getPinAttemptStatus()).toMatchObject({ failedCount: 1, attemptsLeft: 4 });
    for (let i = 2; i <= 4; i++) await expect(kek.changePin(freshPin(), freshPin())).rejects.toBeTruthy();
    p.advance(lockoutDelayForFailures(4));
    await expect(kek.changePin(freshPin(), freshPin())).rejects.toMatchObject({ code: "ATTEMPTS_EXHAUSTED" });
    expect(calls).toBe(1);
    expect(await kek.hasKek()).toBe(false);
  }, T);
});
