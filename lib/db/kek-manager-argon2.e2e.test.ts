/**
 * Phase 2 rounds 1+2 (E2E, KekManager over the SecureStore stub and the real KDF paths): a phone
 * that still has a scrypt v2 PIN blob unlocks with its PIN; on that unlock the blob is replaced
 * by the round-2 hardware+PIN envelope with an Argon2id P (same database passphrase), and later
 * unlocks use it without re-wrapping. When native Argon2 is missing, the envelope uses scrypt
 * for P and is upgraded to Argon2id once Argon2 is available. Fresh store, PIN and key per test.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as SecureStore from "expo-secure-store";
import { __resetBiometricStub, __setBiometricStub, SecurityLevel } from "expo-local-authentication";

import { PIN_SCRYPT, resetPinKdfStateForTests, setPinKdfCalibrationClockForTests, serializePinWrappedKek, wrapKekWithPin } from "@/lib/crypto/pin-kek";
import {
  SECURE_STORE_KEK_MODE_KEY,
  SECURE_STORE_LOCAL_KEY_ENVELOPE_KEY,
  SECURE_STORE_PIN_WRAPPED_KEK_KEY,
} from "@/lib/db/constants";
import { parseLocalKeyEnvelope } from "@/lib/db/local-key-envelope";
import { bytesToHex } from "@/lib/db/sql-utils";
import { KekManager } from "@/lib/db/kek-manager";
import {
  argon2CallsForTests,
  setQuickCryptoArgon2MissingForTests,
} from "@/lib/test/quick-crypto-stub";

const freshPin = () => `pin-${crypto.randomUUID().slice(0, 10)}%`;
const legacyBlob = () => SecureStore.getItemAsync(SECURE_STORE_PIN_WRAPPED_KEK_KEY);
const envelopeRaw = () => SecureStore.getItemAsync(SECURE_STORE_LOCAL_KEY_ENVELOPE_KEY);
const envelope = async () => parseLocalKeyEnvelope((await envelopeRaw())!);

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

/** A phone whose hardware-bound envelope was sealed with scrypt (e.g. while native Argon2 was missing). */
async function scryptEnvelopePhone() {
  const pin = freshPin();
  setQuickCryptoArgon2MissingForTests(true);
  const setup = new KekManager();
  await setup.createKek(pin);
  const passphrase = await setup.getPassphraseForDb();
  setup.clearCachedPassphrase();
  setQuickCryptoArgon2MissingForTests(false);
  resetPinKdfStateForTests();
  setPinKdfCalibrationClockForTests(() => 0);
  argon2CallsForTests.length = 0;
  return { pin, passphrase };
}

// Calibration is timed by the machine's load; it has its own deterministic unit tests
// (pin-kek.test.ts). Here the wrap always sees a fast phone.
beforeEach(() => setPinKdfCalibrationClockForTests(() => 0));

describe("KekManager: scrypt → Argon2id on unlock", () => {
  it(
    "unlocks a scrypt envelope, replaces it by an Argon2id envelope around the same key, then keeps it",
    async () => {
      const { pin, passphrase } = await scryptEnvelopePhone();
      expect("alg" in (await envelope()).kdf).toBe(false);

      const a = new KekManager();
      expect(await a.getPassphraseForDb({ pin })).toBe(passphrase);
      expect(await legacyBlob()).toBeNull();
      const env = await envelope();
      expect(env.v).toBe(4);
      expect(env.kdf).toEqual({ alg: "argon2id", m: 65536, t: 3, p: 1, dkLen: 32 });
      expect(await SecureStore.getItemAsync(SECURE_STORE_KEK_MODE_KEY)).toBe("pin");

      const b = new KekManager();
      argon2CallsForTests.length = 0;
      const before = await envelopeRaw();
      expect(await b.getPassphraseForDb({ pin })).toBe(passphrase);
      expect(argon2CallsForTests).toHaveLength(1); // unwrap only, no re-wrap
      expect(await envelopeRaw()).toBe(before);
      await expect(new KekManager().getPassphraseForDb({ pin: freshPin() })).rejects.toMatchObject({ code: "AUTH_FAILED" });
    },
    120_000,
  );

  it(
    "native Argon2 missing: scrypt envelope unlocks without re-wrap, and Argon2 upgrades it once available",
    async () => {
      const { pin, passphrase } = await scryptEnvelopePhone();
      setQuickCryptoArgon2MissingForTests(true);
      const a = new KekManager();
      expect(await a.getPassphraseForDb({ pin })).toBe(passphrase);
      expect(await legacyBlob()).toBeNull();
      expect("alg" in (await envelope()).kdf).toBe(false);
      const second = await envelopeRaw();
      expect(await new KekManager().getPassphraseForDb({ pin })).toBe(passphrase);
      expect(await envelopeRaw()).toBe(second); // no re-wrap while Argon2 is known missing
      await expect(new KekManager().getPassphraseForDb({ pin: freshPin() })).rejects.toMatchObject({ code: "AUTH_FAILED" });

      // Updated build ("app restart"): the next PIN unlock moves P to Argon2id, same key.
      setQuickCryptoArgon2MissingForTests(false);
      resetPinKdfStateForTests();
      setPinKdfCalibrationClockForTests(() => 0);
      expect(await new KekManager().getPassphraseForDb({ pin })).toBe(passphrase);
      expect((await envelope()).kdf).toMatchObject({ alg: "argon2id" });
      expect(await new KekManager().getPassphraseForDb({ pin })).toBe(passphrase);
    },
    120_000,
  );

  it(
    "P2-20: a legacy PIN-only scrypt blob (no envelope) is refused with DEVICE_KEY_GONE instead of upgraded",
    async () => {
      const pin = freshPin();
      const passphrase = bytesToHex(crypto.getRandomValues(new Uint8Array(32)));
      const old = await wrapKekWithPin(passphrase, pin, PIN_SCRYPT);
      await SecureStore.setItemAsync(SECURE_STORE_PIN_WRAPPED_KEK_KEY, serializePinWrappedKek(old));
      await SecureStore.setItemAsync(SECURE_STORE_KEK_MODE_KEY, "pin");

      await expect(new KekManager().getPassphraseForDb({ pin })).rejects.toMatchObject({
        code: "DEVICE_KEY_GONE",
        detail: "LEGACY_PIN_BLOB",
      });
      expect(await envelopeRaw()).toBeNull();
    },
    120_000,
  );
});
