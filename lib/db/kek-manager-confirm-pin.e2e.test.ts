/**
 * Phase 3 round 1b — KekManager.confirmPin (the PIN check before sending the chat history): the
 * right PIN passes without changing anything, a wrong PIN counts toward the lockout like an
 * unlock, and the duress PIN wipes silently. KekManager over the SecureStore stub and a hardware-key
 * stub with a fast stand-in KDF; fresh store, keys and PINs per test.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as SecureStore from "expo-secure-store";

import { resetPinKdfStateForTests } from "@/lib/crypto/pin-kek";
import type { LockoutTime } from "@/lib/crypto/pin-lockout";
import { KekManager, type SilentWipeReason } from "@/lib/db/kek-manager";
import { HardwareKeys } from "@/lib/identity/hardware-keys";
import { MemorySecretStorage, SoftwareKeyBackend } from "@/lib/identity/software-keys";
import { useFastPinKdf, useRealPinKdf } from "@/lib/test/fast-pin-kdf";
import { MemoryNativeKeyBackend } from "@/lib/test/hardware-keys-stub";

const stub = SecureStore as typeof SecureStore & { __resetSecureStoreStub(): void };
const freshPin = () => "pin-" + crypto.randomUUID().slice(0, 10) + "#";

function phone() {
  const native = new MemoryNativeKeyBackend("STRONGBOX");
  const keys = new HardwareKeys({ native, software: new SoftwareKeyBackend(new MemorySecretStorage()), minLevel: "SOFTWARE" });
  const clock: { t: LockoutTime } = { t: { mono: 3_000_000 + Math.floor(Math.random() * 1e6), bootId: "boot-" + crypto.randomUUID() } };
  return new KekManager({ hardwareKeys: keys, clock: () => clock.t });
}

beforeEach(() => {
  stub.__resetSecureStoreStub();
  resetPinKdfStateForTests();
  useFastPinKdf();
});
afterEach(() => {
  useRealPinKdf();
});

describe("KekManager.confirmPin (history transfer)", () => {
  it("accepts the app PIN and leaves the database key and lock state unchanged", async () => {
    const kek = phone();
    const pin = freshPin();
    await kek.createKek(pin);
    const before = await kek.getPassphraseForDb();
    await expect(kek.confirmPin(pin)).resolves.toBeUndefined();
    expect(await kek.getPassphraseForDb()).toBe(before);
    expect((await kek.getPinAttemptStatus()).failedCount).toBe(0);
  });

  it("a wrong PIN throws and counts as a failed attempt", async () => {
    const kek = phone();
    const pin = freshPin();
    await kek.createKek(pin);
    await expect(kek.confirmPin(freshPin())).rejects.toThrow();
    expect((await kek.getPinAttemptStatus()).failedCount).toBe(1);
  });

  it("the duress PIN wipes silently instead of confirming", async () => {
    const kek = phone();
    const pin = freshPin();
    const duress = freshPin();
    await kek.createKek(pin);
    await kek.getPassphraseForDb();
    await kek.setDuressPin(pin, duress);
    const reasons: SilentWipeReason[] = [];
    kek.setAttemptLimitHandler(async (r) => void reasons.push(r));
    await expect(kek.confirmPin(duress)).rejects.toThrow();
    expect(reasons).toEqual(["duress"]);
    expect(await kek.hasKek()).toBe(false);
  });
});
