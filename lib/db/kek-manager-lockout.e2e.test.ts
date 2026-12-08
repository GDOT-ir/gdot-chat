/**
 * Phase 2 round 0 (E2E over the real KDF + SecureStore stub, no mocks of the PIN path): the
 * wrong-PIN delays follow PIN_LOCKOUT_SCHEDULE_MS, a refused try inside a delay does not run the
 * KDF or add a failure, and the right PIN after the delay unlocks the same KEK and resets the count.
 * Fresh PINs, store and clock per test.
 */
import { beforeEach, describe, expect, it } from "vitest";
import * as SecureStore from "expo-secure-store";
import { __resetBiometricStub, __setBiometricStub, SecurityLevel } from "expo-local-authentication";

import { PIN_LOCKOUT_SCHEDULE_MS } from "@/lib/crypto/pin-lockout";
import { SECURE_STORE_PIN_LOCKOUT_KEY } from "@/lib/db/constants";
import { KekManager } from "@/lib/db/kek-manager";

const freshPin = () => `pin-${crypto.randomUUID().slice(0, 10)}#`;
const lockout = async () => JSON.parse((await SecureStore.getItemAsync(SECURE_STORE_PIN_LOCKOUT_KEY)) ?? "null") as { failedCount: number; lockedUntil: number } | null;

beforeEach(() => {
  (SecureStore as { __resetSecureStoreStub?: () => void }).__resetSecureStoreStub?.();
  __resetBiometricStub();
  __setBiometricStub({ hasHardware: false, enrolled: false, level: SecurityLevel.NONE });
});

describe("wrong-PIN delays end to end", () => {
  it("1st wrong → no delay, 2nd → 1 s, 3rd → 2 s; refused tries do not count; right PIN resets", async () => {
    let now = 70_000_000 + Math.floor(Math.random() * 1_000_000);
    const pin = freshPin();
    const kek = new KekManager({ clock: () => now });
    await kek.createKek(pin);
    const original = await kek.getPassphraseForDb();
    kek.clearCachedPassphrase();

    await expect(kek.getPassphraseForDb({ pin: freshPin() })).rejects.toMatchObject({ code: "AUTH_FAILED" });
    expect(await lockout()).toEqual({ failedCount: 1, lockedUntil: 0 });

    await expect(kek.getPassphraseForDb({ pin: freshPin() })).rejects.toMatchObject({ code: "LOCKOUT" });
    expect(await lockout()).toEqual({ failedCount: 2, lockedUntil: now + PIN_LOCKOUT_SCHEDULE_MS[2] });

    // Inside the delay: refused up front, even the right PIN; the count stays 2.
    await expect(kek.getPassphraseForDb({ pin })).rejects.toMatchObject({ code: "LOCKOUT" });
    expect((await lockout())?.failedCount).toBe(2);

    now += PIN_LOCKOUT_SCHEDULE_MS[2];
    await expect(kek.getPassphraseForDb({ pin: freshPin() })).rejects.toMatchObject({ code: "LOCKOUT", message: expect.stringMatching(/2s/) });
    expect(await lockout()).toEqual({ failedCount: 3, lockedUntil: now + PIN_LOCKOUT_SCHEDULE_MS[3] });

    now += PIN_LOCKOUT_SCHEDULE_MS[3];
    expect(await kek.getPassphraseForDb({ pin })).toBe(original);
    expect(await lockout()).toEqual({ failedCount: 0, lockedUntil: 0 });
  }, 60_000);
});
