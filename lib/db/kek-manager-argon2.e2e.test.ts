/**
 * Phase 2 round 1 (E2E, KekManager over the SecureStore stub and the real KDF paths): a phone
 * that still has a scrypt v2 PIN blob unlocks with its PIN, the blob is re-wrapped as Argon2id v3
 * on that unlock (same database passphrase), and later unlocks use Argon2id without re-wrapping.
 * When native Argon2 is missing, the scrypt blob keeps working and stays scrypt. Fresh store,
 * PIN and KEK per test.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as SecureStore from "expo-secure-store";
import { __resetBiometricStub, __setBiometricStub, SecurityLevel } from "expo-local-authentication";

import { parsePinWrappedKek, PIN_SCRYPT, resetPinKdfStateForTests, setPinKdfCalibrationClockForTests, serializePinWrappedKek, wrapKekWithPin } from "@/lib/crypto/pin-kek";
import { SECURE_STORE_KEK_MODE_KEY, SECURE_STORE_PIN_WRAPPED_KEK_KEY } from "@/lib/db/constants";
import { KekManager } from "@/lib/db/kek-manager";
import {
  argon2CallsForTests,
  setQuickCryptoArgon2MissingForTests,
} from "@/lib/test/quick-crypto-stub";

const freshPin = () => `pin-${crypto.randomUUID().slice(0, 10)}%`;
const storedBlob = async () => parsePinWrappedKek((await SecureStore.getItemAsync(SECURE_STORE_PIN_WRAPPED_KEK_KEY))!);

beforeEach(() => {
  (SecureStore as { __resetSecureStoreStub?: () => void }).__resetSecureStoreStub?.();
  __resetBiometricStub();
  __setBiometricStub({ hasHardware: false, enrolled: false, level: SecurityLevel.NONE });
});

afterEach(() => {
  setQuickCryptoArgon2MissingForTests(false);
  resetPinKdfStateForTests();
  argon2CallsForTests.length = 0;
});

/** A phone set up before round 1: KEK wrapped with native scrypt v2 (what the app wrote). */
async function scryptPhone() {
  const pin = freshPin();
  const kek = new KekManager();
  await kek.createKek(pin);
  const passphrase = await kek.getPassphraseForDb();
  kek.clearCachedPassphrase();
  // Replace the new blob with a scrypt v2 wrap of the same KEK, as an older build stored it.
  const { unwrapKekWithPin } = await import("@/lib/crypto/pin-kek");
  const kekHex = await unwrapKekWithPin(await storedBlob(), pin);
  const old = await wrapKekWithPin(kekHex, pin, PIN_SCRYPT);
  await SecureStore.setItemAsync(SECURE_STORE_PIN_WRAPPED_KEK_KEY, serializePinWrappedKek(old));
  argon2CallsForTests.length = 0;
  return { pin, passphrase };
}

// Calibration is timed by the machine's load; it has its own deterministic unit tests
// (pin-kek.test.ts). Here the wrap always sees a fast phone.
beforeEach(() => setPinKdfCalibrationClockForTests(() => 0));

describe("KekManager: scrypt → Argon2id on unlock", () => {
  it(
    "unlocks the old blob, re-wraps as v3 with the same passphrase, then stays v3",
    async () => {
      const { pin, passphrase } = await scryptPhone();
      expect((await storedBlob()).v).toBe(2);

      const a = new KekManager();
      expect(await a.getPassphraseForDb({ pin })).toBe(passphrase);
      const v3 = await storedBlob();
      expect(v3.v).toBe(3);
      expect(v3.kdf).toEqual({ alg: "argon2id", m: 65536, t: 3, p: 1, dkLen: 32 });
      expect(await SecureStore.getItemAsync(SECURE_STORE_KEK_MODE_KEY)).toBeTruthy();

      const b = new KekManager();
      argon2CallsForTests.length = 0;
      expect(await b.getPassphraseForDb({ pin })).toBe(passphrase);
      expect(argon2CallsForTests).toHaveLength(1); // unwrap only, no re-wrap
      expect(serializePinWrappedKek(await storedBlob())).toBe(serializePinWrappedKek(v3));
      await expect(new KekManager().getPassphraseForDb({ pin: freshPin() })).rejects.toMatchObject({ code: "AUTH_FAILED" });
    },
    120_000,
  );

  it(
    "native Argon2 missing: the scrypt blob still unlocks, is kept, and the app works",
    async () => {
      const { pin, passphrase } = await scryptPhone();
      setQuickCryptoArgon2MissingForTests(true);
      const a = new KekManager();
      expect(await a.getPassphraseForDb({ pin })).toBe(passphrase);
      const after = await storedBlob();
      expect(after.v).toBe(2);
      // First try re-wrapped with scrypt (Argon2 unknown yet); later unlocks leave it alone.
      const second = await SecureStore.getItemAsync(SECURE_STORE_PIN_WRAPPED_KEK_KEY);
      a.clearCachedPassphrase();
      expect(await new KekManager().getPassphraseForDb({ pin })).toBe(passphrase);
      expect(await SecureStore.getItemAsync(SECURE_STORE_PIN_WRAPPED_KEK_KEY)).toBe(second);
      await expect(new KekManager().getPassphraseForDb({ pin: freshPin() })).rejects.toMatchObject({ code: "AUTH_FAILED" });
    },
    120_000,
  );
});
