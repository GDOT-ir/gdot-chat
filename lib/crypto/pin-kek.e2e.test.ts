/**
 * E2E over the real KDF code paths (vitest's quick-crypto stub runs real Argon2id / scrypt):
 * an old scrypt blob unlocks, is re-wrapped as Argon2id v3 (64 MiB / t=3 / p=1 in the blob),
 * and the v3 blob unlocks the same KEK with no further upgrade. Fresh KEK + PIN per test.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { bytesToHex } from "@/lib/db/sql-utils";
import { argon2CallsForTests } from "@/lib/test/quick-crypto-stub";

import {
  needsPinKdfUpgrade,
  PIN_KEK_BLOB_VERSION,
  PIN_SCRYPT_LEGACY,
  resetPinKdfStateForTests,
  setPinKdfCalibrationClockForTests,
  unwrapKekWithPin,
  wrapKekWithPin,
} from "./pin-kek";
import { PIN_ARGON2 } from "./pin-argon2";

afterEach(() => {
  resetPinKdfStateForTests();
  argon2CallsForTests.length = 0;
});

// Calibration is timed by the machine's load; it has its own deterministic unit tests
// (pin-kek.test.ts). Here the wrap always sees a fast phone.
beforeEach(() => setPinKdfCalibrationClockForTests(() => 0));

describe("pin-kek E2E upgrade path", () => {
  it(
    "legacy scrypt blob → unlock → Argon2id v3 → unlock again, no further upgrade",
    async () => {
      const kekBytes = crypto.getRandomValues(new Uint8Array(32));
      const kek = bytesToHex(kekBytes);
      const pin = `e2e_${crypto.randomUUID().slice(0, 10)}`;

      const legacy = await wrapKekWithPin(kek, pin, PIN_SCRYPT_LEGACY);
      const storedLegacy = {
        saltB64: legacy.saltB64,
        nonceB64: legacy.nonceB64,
        ciphertextB64: legacy.ciphertextB64,
        kdf: { ...PIN_SCRYPT_LEGACY },
      };
      expect(needsPinKdfUpgrade(storedLegacy)).toBe(true);
      expect(await unwrapKekWithPin(storedLegacy, pin)).toBe(kek);

      const upgraded = await wrapKekWithPin(kek, pin);
      expect(upgraded.v).toBe(PIN_KEK_BLOB_VERSION);
      expect(upgraded.kdf).toEqual(PIN_ARGON2);
      expect(needsPinKdfUpgrade(upgraded)).toBe(false);
      expect(await unwrapKekWithPin(upgraded, pin)).toBe(kek);
      // Every Argon2 call went to the native entry point with the target settings.
      expect(argon2CallsForTests.length).toBeGreaterThanOrEqual(2);
      for (const c of argon2CallsForTests) expect(c).toEqual({ algorithm: "argon2id", memory: 65536, passes: 3, parallelism: 1 });
      await expect(unwrapKekWithPin(upgraded, `${pin}x`)).rejects.toMatchObject({ code: "AUTH_FAILED" });
    },
    60_000,
  );
});
