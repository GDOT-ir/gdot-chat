/**
 * Argon2id for the app PIN: RFC 9106 vectors against the noble reference, the native path's
 * parameters, and "never noble on a phone". The vitest quick-crypto stub is noble-backed, so the
 * native path is checked for the exact call it makes and for its failure handling.
 */
import { afterEach, describe, expect, it } from "vitest";

import { bytesToHex } from "@/lib/db/sql-utils";
import {
  argon2CallsForTests,
  setQuickCryptoArgon2FailForTests,
  setQuickCryptoArgon2MissingForTests,
} from "@/lib/test/quick-crypto-stub";

import {
  deriveArgon2idNative,
  deriveArgon2idNoble,
  derivePinArgon2Key,
  isNativePinArgon2Platform,
  PIN_ARGON2,
  PIN_ARGON2_FLOOR,
  validatePinArgon2Params,
} from "./pin-argon2";

const fill = (n: number, b: number) => new Uint8Array(n).fill(b);

afterEach(() => {
  setQuickCryptoArgon2FailForTests(false);
  setQuickCryptoArgon2MissingForTests(false);
  argon2CallsForTests.length = 0;
});

describe("Argon2id reference (RFC 9106)", () => {
  it("§5.3 test vector: argon2id m=32 t=3 p=4, secret + associated data", () => {
    const tag = deriveArgon2idNoble(fill(32, 0x01), fill(16, 0x02), { m: 32, t: 3, p: 4, dkLen: 32 }, {
      secret: fill(8, 0x03),
      associatedData: fill(12, 0x04),
    });
    expect(bytesToHex(tag)).toBe("0d640df58d78766c08c037a34a8b53c9d01ef0452d75b65eb52520e96b01e659");
  });

  it("the native call (stub) agrees with the reference for random inputs", async () => {
    const pw = crypto.getRandomValues(new Uint8Array(20));
    const salt = crypto.getRandomValues(new Uint8Array(16));
    const k = { m: 64, t: 3, p: 1, dkLen: 32 };
    expect(bytesToHex(await deriveArgon2idNative(pw, salt, k))).toBe(bytesToHex(deriveArgon2idNoble(pw, salt, k)));
  });
});

describe("derivePinArgon2Key on a phone (Platform.OS ios in unit tests)", () => {
  it("runs argon2id natively with the blob's m / t / p (KiB, passes, lanes)", async () => {
    expect(isNativePinArgon2Platform()).toBe(true);
    const pw = crypto.getRandomValues(new Uint8Array(12));
    const salt = crypto.getRandomValues(new Uint8Array(16));
    const key = await derivePinArgon2Key(pw, salt, { ...PIN_ARGON2_FLOOR });
    expect(key).toHaveLength(32);
    expect(argon2CallsForTests).toEqual([{ algorithm: "argon2id", memory: 32768, passes: 3, parallelism: 1 }]);
  });

  it("native failure is NATIVE_ARGON2_UNAVAILABLE, never a JS fallback", async () => {
    setQuickCryptoArgon2FailForTests(true);
    await expect(
      derivePinArgon2Key(fill(8, 1), fill(16, 2), { ...PIN_ARGON2_FLOOR }),
    ).rejects.toMatchObject({ code: "NATIVE_ARGON2_UNAVAILABLE" });
    setQuickCryptoArgon2MissingForTests(true);
    await expect(
      derivePinArgon2Key(fill(8, 1), fill(16, 2), { ...PIN_ARGON2_FLOOR }),
    ).rejects.toMatchObject({ code: "NATIVE_ARGON2_UNAVAILABLE" });
  });

  it("platform detection", () => {
    expect(isNativePinArgon2Platform("android")).toBe(true);
    expect(isNativePinArgon2Platform("web")).toBe(false);
  });
});

describe("validatePinArgon2Params", () => {
  it("accepts target and floor, rejects anything outside", () => {
    expect(validatePinArgon2Params({ ...PIN_ARGON2 })).toEqual(PIN_ARGON2);
    expect(validatePinArgon2Params({ ...PIN_ARGON2_FLOOR })).toEqual(PIN_ARGON2_FLOOR);
    for (const bad of [null, {}, { ...PIN_ARGON2, m: 32767 }, { ...PIN_ARGON2, t: 2 }, { ...PIN_ARGON2, m: 1.5 }, { ...PIN_ARGON2, alg: "scrypt" }]) {
      expect(() => validatePinArgon2Params(bad)).toThrow();
    }
  });
});
