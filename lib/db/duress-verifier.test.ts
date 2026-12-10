/**
 * Phase 2 round 4 — API tests of the duress verifier and the one-pass PIN check: real / duress /
 * wrong PIN, duress ≠ real, the dummy record (always present, same size), the constant-time
 * compare, one KDF pass per attempt, and similar timing for all three PINs. Fresh hardware stub,
 * PINs and keys per test; a counting stand-in KDF (the real Argon2id is covered elsewhere).
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { setPinArgon2DeriveForTests } from "@/lib/crypto/pin-argon2";
import { resetPinKdfStateForTests, setPinKdfCalibrationClockForTests } from "@/lib/crypto/pin-kek";
import { base64ToBytes } from "@/lib/crypto/encoding";
import {
  constantTimeEqual,
  DURESS_SALT_BYTES,
  DURESS_TAG_BYTES,
  dummyDuressRecord,
  makeDuressRecord,
  matchesDuress,
  parseDuressRecord,
  serializeDuressRecord,
} from "@/lib/db/duress-verifier";
import { checkLocalKeyPin, pinKeyMatchesDuress, rewrapLocalKey, sealDuressRecord, sealLocalKey } from "@/lib/db/local-key-envelope";
import { HardwareKeys } from "@/lib/identity/hardware-keys";
import { MemorySecretStorage, SoftwareKeyBackend } from "@/lib/identity/software-keys";
import { useFastPinKdf, useRealPinKdf } from "@/lib/test/fast-pin-kdf";
import { MemoryNativeKeyBackend } from "@/lib/test/hardware-keys-stub";

const freshPin = () => `pin-${crypto.randomUUID().slice(0, 10)}#`;
const rnd = (n: number) => crypto.getRandomValues(new Uint8Array(n));
const phone = () => new HardwareKeys({ native: new MemoryNativeKeyBackend("STRONGBOX"), software: new SoftwareKeyBackend(new MemorySecretStorage()), minLevel: "SOFTWARE" });

beforeEach(() => {
  setPinKdfCalibrationClockForTests(() => 0);
  useFastPinKdf();
});
afterEach(() => {
  useRealPinKdf();
  resetPinKdfStateForTests();
});

describe("duress verifier records", () => {
  it("dummy and real records have the same fields and sizes (storage does not reveal a duress PIN)", () => {
    const dummy = dummyDuressRecord();
    const real = makeDuressRecord(rnd(32), rnd(32));
    for (const r of [dummy, real]) {
      expect(Object.keys(JSON.parse(serializeDuressRecord(r)))).toEqual(["v", "saltB64", "tagB64"]);
      expect(base64ToBytes(r.saltB64)).toHaveLength(DURESS_SALT_BYTES);
      expect(base64ToBytes(r.tagB64)).toHaveLength(DURESS_TAG_BYTES);
    }
    expect(serializeDuressRecord(dummy).length).toBe(serializeDuressRecord(real).length);
    expect(dummyDuressRecord().tagB64).not.toBe(dummy.tagB64);
  });

  it("matches only the same H and P", () => {
    const h = rnd(32);
    const p = rnd(32);
    const r = makeDuressRecord(h, p);
    expect(matchesDuress(r, h, p)).toBe(true);
    expect(matchesDuress(r, rnd(32), p)).toBe(false);
    expect(matchesDuress(r, h, rnd(32))).toBe(false);
    expect(matchesDuress(dummyDuressRecord(), h, p)).toBe(false);
  });

  it("parse round-trips and rejects malformed records", () => {
    const r = dummyDuressRecord();
    expect(parseDuressRecord(serializeDuressRecord(r))).toEqual(r);
    for (const bad of [null, "", "{x", JSON.stringify({ v: 2, saltB64: r.saltB64, tagB64: r.tagB64 }), JSON.stringify({ v: 1, saltB64: "AA==", tagB64: r.tagB64 })]) {
      expect(parseDuressRecord(bad)).toBeNull();
    }
  });

  it("constant-time compare: correct for equal, different and different-length inputs", () => {
    const a = rnd(32);
    expect(constantTimeEqual(a, new Uint8Array(a))).toBe(true);
    const b = new Uint8Array(a);
    b[31] ^= 1;
    expect(constantTimeEqual(a, b)).toBe(false);
    b.set(a);
    b[0] ^= 0x80;
    expect(constantTimeEqual(a, b)).toBe(false);
    expect(constantTimeEqual(a, a.slice(0, 31))).toBe(false);
    expect(constantTimeEqual(new Uint8Array(0), new Uint8Array(0))).toBe(true);
  });
});

describe("one-pass PIN check with duress", () => {
  async function setup() {
    const keys = phone();
    const k = rnd(32);
    const pin = freshPin();
    const duressPin = freshPin();
    const { envelope } = await sealLocalKey(keys, k, pin);
    const record = await sealDuressRecord(keys, envelope, duressPin);
    return { keys, k, pin, duressPin, envelope, record };
  }

  it("real PIN → the key; duress PIN → duress; other PIN → AUTH_FAILED; no record behaves like a dummy", async () => {
    const s = await setup();
    const real = await checkLocalKeyPin(s.keys, s.envelope, s.pin, s.record);
    expect(real).toMatchObject({ kind: "real" });
    expect(real.kind === "real" && real.key).toEqual(s.k);
    expect(await checkLocalKeyPin(s.keys, s.envelope, s.duressPin, s.record)).toEqual({ kind: "duress" });
    await expect(checkLocalKeyPin(s.keys, s.envelope, freshPin(), s.record)).rejects.toMatchObject({ code: "AUTH_FAILED" });
    await expect(checkLocalKeyPin(s.keys, s.envelope, s.duressPin, null)).rejects.toMatchObject({ code: "AUTH_FAILED" });
    await expect(checkLocalKeyPin(s.keys, s.envelope, s.duressPin, dummyDuressRecord())).rejects.toMatchObject({ code: "AUTH_FAILED" });
  });

  it("the duress PIN must differ from the real PIN", async () => {
    const keys = phone();
    const pin = freshPin();
    const { envelope } = await sealLocalKey(keys, rnd(32), pin);
    await expect(sealDuressRecord(keys, envelope, pin)).rejects.toMatchObject({ code: "DURESS_PIN_INVALID" });
  });

  it("one KDF pass per attempt, whichever PIN is typed", async () => {
    const s = await setup();
    let calls = 0;
    const { hmac } = await import("@noble/hashes/hmac.js");
    const { sha256 } = await import("@noble/hashes/sha2.js");
    setPinArgon2DeriveForTests(async (pw, salt, p) => {
      calls++;
      return hmac(sha256, new Uint8Array([...salt, ...new TextEncoder().encode(`${p.m}:${p.t}:${p.p}`)]), pw).slice(0, p.dkLen);
    });
    for (const pin of [s.pin, s.duressPin, freshPin()]) {
      calls = 0;
      await checkLocalKeyPin(s.keys, s.envelope, pin, s.record).catch(() => undefined);
      expect(calls).toBe(1);
    }
  });

  it("real, duress and wrong PIN take about the same time (KDF-dominated)", async () => {
    const s = await setup();
    const KDF_MS = 60;
    const { hmac } = await import("@noble/hashes/hmac.js");
    const { sha256 } = await import("@noble/hashes/sha2.js");
    setPinArgon2DeriveForTests(async (pw, salt, p) => {
      await new Promise((r) => setTimeout(r, KDF_MS));
      return hmac(sha256, new Uint8Array([...salt, ...new TextEncoder().encode(`${p.m}:${p.t}:${p.p}`)]), pw).slice(0, p.dkLen);
    });
    const median = async (pin: string) => {
      const times: number[] = [];
      for (let i = 0; i < 5; i++) {
        const t0 = performance.now();
        await checkLocalKeyPin(s.keys, s.envelope, pin, s.record).catch(() => undefined);
        times.push(performance.now() - t0);
      }
      return times.sort((a, b) => a - b)[2]!;
    };
    const m = [await median(s.pin), await median(s.duressPin), await median(freshPin())];
    expect(Math.max(...m) - Math.min(...m)).toBeLessThan(KDF_MS / 2);
  }, 30_000);

  it("a PIN change that keeps the pin salt keeps the duress PIN valid; the new PIN can be tested against it", async () => {
    const s = await setup();
    const newPin = freshPin();
    const sealed = await rewrapLocalKey(s.keys, s.envelope, s.k, newPin, { keepPinKdf: true });
    expect(sealed.envelope.pinSaltB64).toBe(s.envelope.pinSaltB64);
    expect(await checkLocalKeyPin(s.keys, sealed.envelope, s.duressPin, s.record)).toEqual({ kind: "duress" });
    expect(await pinKeyMatchesDuress(s.keys, sealed.envelope, sealed.pinKey, s.record)).toBe(false);
    const toDuress = await rewrapLocalKey(s.keys, s.envelope, s.k, s.duressPin, { keepPinKdf: true });
    expect(await pinKeyMatchesDuress(s.keys, toDuress.envelope, toDuress.pinKey, s.record)).toBe(true);
  });
});
