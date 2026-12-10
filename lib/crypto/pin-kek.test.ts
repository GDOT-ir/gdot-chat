import { afterEach, describe, expect, test, vi } from "vitest";

import { AppAuthError } from "@/lib/auth/app-auth-error";
import { bytesToHex } from "@/lib/db/sql-utils";
import { scrypt as nobleScrypt } from "@noble/hashes/scrypt.js";

import {
  APP_PIN_MIN_LENGTH,
  isPinArgon2KnownUnavailable,
  needsPinKdfUpgrade,
  parsePinWrappedKek,
  PIN_KEK_BLOB_VERSION,
  PIN_KEK_SCRYPT_BLOB_VERSION,
  PIN_SCRYPT,
  PIN_SCRYPT_FLOOR,
  PIN_SCRYPT_LEGACY,
  PIN_SCRYPT_MAX,
  resolvePinScryptParams,
  resetPinKdfStateForTests,
  serializePinWrappedKek,
  unwrapKekWithPin,
  validateAppPin,
  wrapKekWithPin,
} from "./pin-kek";
import {
  deriveArgon2idNoble,
  PIN_ARGON2,
  PIN_ARGON2_FLOOR,
  PIN_ARGON2_SLOW_MS,
  setPinArgon2DeriveForTests,
  type PinArgon2Params,
} from "./pin-argon2";
import { setPinScryptDeriveForTests } from "./pin-scrypt";

function randomKekHex(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return bytesToHex(bytes);
}

function randomPin(): string {
  return `pin_${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`;
}

// Round 10: scrypt settings below the floor (N=2^15) are refused, so the "fast" test setting is the floor itself.
const FAST = { N: 2 ** 15, r: 8, p: 1, dkLen: 32 } as const;

const nobleScryptDerive = async (password: Uint8Array, salt: Uint8Array, params: { N: number; r: number; p: number; dkLen: number }) =>
  nobleScrypt(password, salt, { N: params.N, r: params.r, p: params.p, dkLen: params.dkLen });

/**
 * Fast stand-in for Argon2id at the stored settings: real Argon2id (noble) at 1/256 of the
 * memory, keyed by m/t/p so different settings still give different keys.
 */
const argonCalls: PinArgon2Params[] = [];
const fastArgon = async (password: Uint8Array, salt: Uint8Array, k: PinArgon2Params) => {
  argonCalls.push(k);
  const tag = new TextEncoder().encode(`${k.m}/${k.t}/${k.p}`);
  return deriveArgon2idNoble(password, salt, { m: 256, t: 1, p: 1, dkLen: k.dkLen }, { associatedData: tag });
};

afterEach(() => {
  setPinScryptDeriveForTests(null);
  setPinArgon2DeriveForTests(null);
  resetPinKdfStateForTests();
  argonCalls.length = 0;
});

describe("pin-kek", () => {
  test("rejects short PIN", () => {
    expect(() => validateAppPin("short")).toThrow(AppAuthError);
    expect(() => validateAppPin("a".repeat(APP_PIN_MIN_LENGTH - 1))).toThrow(AppAuthError);
  });

  test("accepts passphrase-style PIN with letters and symbols", () => {
    expect(() => validateAppPin("Correct!Horse")).not.toThrow();
  });

  test("default wrap is Argon2id v3 with 64 MiB / t=3 / p=1 stored in the blob", async () => {
    setPinArgon2DeriveForTests(fastArgon);
    const kek = randomKekHex();
    const pin = randomPin();
    const blob = await wrapKekWithPin(kek, pin);
    expect(blob.v).toBe(PIN_KEK_BLOB_VERSION);
    expect(PIN_KEK_BLOB_VERSION).toBe(3);
    expect(blob.kdf).toEqual({ alg: "argon2id", m: 65536, t: 3, p: 1, dkLen: 32 });
    expect(await unwrapKekWithPin(blob, pin)).toBe(kek);
    expect(needsPinKdfUpgrade(blob)).toBe(false);
    expect(argonCalls.every((k) => k.m === 65536 && k.t === 3 && k.p === 1)).toBe(true);
  });

  test("calibration: a slow 64 MiB derive is redone at the 32 MiB floor, and that blob is kept", async () => {
    let now = 1_000;
    setPinArgon2DeriveForTests(async (pw, salt, k) => {
      if (k.m === PIN_ARGON2.m) now += PIN_ARGON2_SLOW_MS + 1;
      return fastArgon(pw, salt, k);
    });
    const kek = randomKekHex();
    const pin = randomPin();
    const blob = await wrapKekWithPin(kek, pin, PIN_ARGON2, { now: () => now });
    expect(blob.kdf).toEqual({ ...PIN_ARGON2_FLOOR });
    expect(await unwrapKekWithPin(blob, pin)).toBe(kek);
    expect(needsPinKdfUpgrade(blob)).toBe(false);
  });

  test("a fast phone keeps 64 MiB", async () => {
    let now = 0;
    setPinArgon2DeriveForTests(async (pw, salt, k) => {
      now += PIN_ARGON2_SLOW_MS - 1;
      return fastArgon(pw, salt, k);
    });
    const blob = await wrapKekWithPin(randomKekHex(), randomPin(), PIN_ARGON2, { now: () => now });
    expect(blob.kdf).toMatchObject({ m: 65536 });
  });

  test.each([
    ["memory below the 32 MiB floor", { m: 16384 }],
    ["passes below the floor", { t: 2 }],
    ["memory above the max", { m: 1024 * 1024 }],
    ["too many lanes", { p: 64 }],
    ["wrong key length", { dkLen: 16 }],
    ["other algorithm", { alg: "argon2i" }],
  ])("a v3 blob with %s is rejected before any KDF runs", async (_n, patch) => {
    setPinArgon2DeriveForTests(fastArgon);
    const pin = randomPin();
    const blob = await wrapKekWithPin(randomKekHex(), pin);
    const bad = { ...blob, kdf: { ...blob.kdf, ...patch } } as typeof blob;
    argonCalls.length = 0;
    expect(() => parsePinWrappedKek(serializePinWrappedKek(bad))).toThrow(AppAuthError);
    await expect(unwrapKekWithPin(bad, pin)).rejects.toMatchObject({ code: "UNKNOWN" });
    expect(argonCalls).toEqual([]);
  });

  test("changing the stored settings (downgrade attempt) does not open the blob", async () => {
    setPinArgon2DeriveForTests(fastArgon);
    const pin = randomPin();
    const blob = await wrapKekWithPin(randomKekHex(), pin);
    const downgraded = { ...blob, kdf: { ...PIN_ARGON2_FLOOR } };
    await expect(unwrapKekWithPin(downgraded, pin)).rejects.toMatchObject({ code: "AUTH_FAILED" });
  });

  test("native Argon2 missing: falls back to native scrypt v2 and keeps it on later unlocks", async () => {
    setPinArgon2DeriveForTests(async () => {
      throw new AppAuthError("NATIVE_ARGON2_UNAVAILABLE");
    });
    const scrypt = vi.fn(nobleScryptDerive);
    setPinScryptDeriveForTests(scrypt);
    const kek = randomKekHex();
    const pin = randomPin();
    const blob = await wrapKekWithPin(kek, pin);
    expect(blob.v).toBe(PIN_KEK_SCRYPT_BLOB_VERSION);
    expect(blob.kdf).toEqual(PIN_SCRYPT);
    expect(isPinArgon2KnownUnavailable()).toBe(true);
    expect(needsPinKdfUpgrade(blob)).toBe(false);
    expect(scrypt).toHaveBeenCalled();
    // After an app update with native Argon2 the same blob is upgraded.
    resetPinKdfStateForTests();
    expect(needsPinKdfUpgrade(blob)).toBe(true);
  });

  test("other KDF errors are not swallowed into a scrypt fallback", async () => {
    setPinArgon2DeriveForTests(async () => {
      throw new Error("out of memory");
    });
    await expect(wrapKekWithPin(randomKekHex(), randomPin())).rejects.toThrow("out of memory");
    expect(isPinArgon2KnownUnavailable()).toBe(false);
  });

  test("scrypt wrap/unwrap round-trip still works (explicit scrypt params)", async () => {
    const derive = vi.fn(nobleScryptDerive);
    setPinScryptDeriveForTests(derive);
    const kek = randomKekHex();
    const pin = randomPin();
    const blob = await wrapKekWithPin(kek, pin, FAST);
    expect(await unwrapKekWithPin(blob, pin)).toBe(kek);
    expect(blob.kdf).toMatchObject({ N: 2 ** 15 });
    expect(blob.v).toBe(PIN_KEK_SCRYPT_BLOB_VERSION);
    expect(derive).toHaveBeenCalled();
  });

  test("legacy blob without kdf/v still unwraps with N=2^15 and needs upgrade", async () => {
    setPinScryptDeriveForTests(nobleScryptDerive);
    const kek = randomKekHex();
    const pin = randomPin();
    const modern = await wrapKekWithPin(kek, pin, PIN_SCRYPT_LEGACY);
    const legacy = { saltB64: modern.saltB64, nonceB64: modern.nonceB64, ciphertextB64: modern.ciphertextB64 };
    expect(needsPinKdfUpgrade(legacy)).toBe(true);
    expect(await unwrapKekWithPin(legacy, pin)).toBe(kek);
  });

  test("v1 and v2 scrypt blobs need an upgrade to Argon2id", async () => {
    setPinScryptDeriveForTests(nobleScryptDerive);
    const kek = randomKekHex();
    const pin = randomPin();
    const v2 = await wrapKekWithPin(kek, pin, PIN_SCRYPT);
    const v1 = { ...v2, v: 1 };
    expect(needsPinKdfUpgrade(v1)).toBe(true);
    expect(needsPinKdfUpgrade(v2)).toBe(true);
    expect(await unwrapKekWithPin(v1, pin)).toBe(kek);
  });

  test("a v3 blob is never read as scrypt and a scrypt blob never as v3", async () => {
    setPinArgon2DeriveForTests(fastArgon);
    setPinScryptDeriveForTests(nobleScryptDerive);
    const pin = randomPin();
    const v3 = await wrapKekWithPin(randomKekHex(), pin);
    const v2 = await wrapKekWithPin(randomKekHex(), pin, FAST);
    expect(() => parsePinWrappedKek(serializePinWrappedKek({ ...v3, v: 2 }))).toThrow(AppAuthError);
    expect(() => parsePinWrappedKek(serializePinWrappedKek({ ...v2, v: 3 }))).toThrow(AppAuthError);
    expect(() => parsePinWrappedKek(serializePinWrappedKek({ ...v3, v: 4 }))).toThrow(AppAuthError);
  });

  test("wrong PIN fails authentication (Argon2id and scrypt)", async () => {
    setPinArgon2DeriveForTests(fastArgon);
    setPinScryptDeriveForTests(nobleScryptDerive);
    for (const params of [PIN_ARGON2, FAST] as const) {
      const blob = await wrapKekWithPin(randomKekHex(), randomPin(), params);
      await expect(unwrapKekWithPin(blob, randomPin())).rejects.toMatchObject({ code: "AUTH_FAILED" });
    }
  });

  test("serialize/parse preserves blob including kdf and version", async () => {
    setPinArgon2DeriveForTests(fastArgon);
    const blob = await wrapKekWithPin(randomKekHex(), randomPin());
    expect(parsePinWrappedKek(serializePinWrappedKek(blob))).toEqual(blob);
  });

  test("current settings", () => {
    expect(PIN_ARGON2).toEqual({ alg: "argon2id", m: 64 * 1024, t: 3, p: 1, dkLen: 32 });
    expect(PIN_ARGON2_FLOOR).toMatchObject({ m: 32 * 1024, t: 3, p: 1 });
    expect(PIN_SCRYPT.N).toBe(2 ** 17);
    expect(PIN_KEK_BLOB_VERSION).toBe(3);
  });

  describe("round 10: KDF floor for stored scrypt settings", () => {
    const blobWith = (kdf: unknown) => ({ saltB64: "", nonceB64: "", ciphertextB64: "", v: 2, kdf }) as never;
    const ok = { N: 2 ** 17, r: 8, p: 1, dkLen: 32 };

    test("the floor itself, the app's own settings and the old v1 default are accepted", () => {
      expect(resolvePinScryptParams(blobWith({ ...PIN_SCRYPT_FLOOR }))).toEqual({ ...PIN_SCRYPT_FLOOR });
      expect(resolvePinScryptParams(blobWith({ ...PIN_SCRYPT }))).toEqual({ ...PIN_SCRYPT });
      expect(resolvePinScryptParams({ saltB64: "", nonceB64: "", ciphertextB64: "" } as never)).toEqual({ ...PIN_SCRYPT_LEGACY });
    });

    test.each([
      ["N below the floor", { ...ok, N: 2 ** 14 }],
      ["N = 2 (the old check let this through)", { ...ok, N: 2 }],
      ["N not a power of two", { ...ok, N: 2 ** 16 + 1 }],
      ["r below the floor", { ...ok, r: 7 }],
      ["p below the floor", { ...ok, p: 0 }],
      ["dkLen not 32", { ...ok, dkLen: 16 }],
      ["N above the ceiling", { ...ok, N: 2 ** 19 }],
      ["r above the ceiling", { ...ok, r: 17 }],
      ["p above the ceiling", { ...ok, p: 5 }],
      ["memory 128·N·r above 256 MiB", { ...ok, N: 2 ** 18, r: 16 }],
      ["non-integer N", { ...ok, N: 2 ** 15 + 0.5 }],
      ["string N", { ...ok, N: "131072" }],
    ])("refuses %s", (_name, kdf) => {
      expect(() => resolvePinScryptParams(blobWith(kdf))).toThrow(AppAuthError);
      expect(PIN_SCRYPT_MAX.N).toBe(2 ** 18);
    });

    test("a blob that asks for scrypt below the floor does not unwrap, whatever the PIN", async () => {
      setPinScryptDeriveForTests(nobleScryptDerive);
      const kek = randomKekHex();
      const pin = randomPin();
      const blob = await wrapKekWithPin(kek, pin, FAST);
      const weakened = { ...blob, kdf: { ...FAST, N: 2 ** 10 } };
      await expect(unwrapKekWithPin(weakened, pin)).rejects.toMatchObject({ code: "UNKNOWN" });
    });

    test("an Argon2id blob below the Argon2 floor is refused too", () => {
      const weak = { saltB64: "", nonceB64: "", ciphertextB64: "", v: 3, kdf: { ...PIN_ARGON2_FLOOR, m: PIN_ARGON2_FLOOR.m / 2 } };
      expect(() => needsPinKdfUpgrade(weak as never)).toThrow(AppAuthError);
      const weakT = { ...weak, kdf: { ...PIN_ARGON2_FLOOR, t: PIN_ARGON2_FLOOR.t - 1 } };
      expect(() => needsPinKdfUpgrade(weakT as never)).toThrow(AppAuthError);
    });
  });
});
