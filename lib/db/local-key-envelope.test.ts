/**
 * Phase 2 round 2 (D3) — API tests of the local DB key envelope: K = AES-GCM(HKDF(H ‖ P), K).
 * Every test makes its own hardware stub, PIN and key.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { resetPinKdfStateForTests, setPinKdfCalibrationClockForTests } from "@/lib/crypto/pin-kek";
import {
  deriveLocalKek,
  LOCAL_H_AAD,
  LOCAL_KEK_INFO,
  LOCAL_KEY_WRAP_ALIAS,
  localKeyBackend,
  openLocalKeyWithPin,
  openLocalKeyWithPinKey,
  parseLocalKeyEnvelope,
  rewrapLocalKey,
  sealLocalKey,
  serializeLocalKeyEnvelope,
  type LocalKeyEnvelope,
} from "@/lib/db/local-key-envelope";
import { base64ToBytes, bytesToBase64 } from "@/lib/crypto/encoding";
import { HardwareKeys, IDENTITY_WRAP_ALIAS } from "@/lib/identity/hardware-keys";
import { IDENTITY_KEY_AAD, IdentityKeyProtector } from "@/lib/identity/identity-key-protector";
import { MemorySecretStorage, SoftwareKeyBackend } from "@/lib/identity/software-keys";
import { MemoryNativeKeyBackend } from "@/lib/test/hardware-keys-stub";

const T = 60_000;
const freshPin = () => `pin-${crypto.randomUUID().slice(0, 10)}#`;
const freshKey = () => crypto.getRandomValues(new Uint8Array(32));

function phone(opts: { hardware?: boolean } = {}) {
  const native = opts.hardware === false ? null : new MemoryNativeKeyBackend("STRONGBOX");
  return { native, keys: new HardwareKeys({ native, software: new SoftwareKeyBackend(new MemorySecretStorage()), minLevel: "SOFTWARE" }) };
}

beforeEach(() => setPinKdfCalibrationClockForTests(() => 0));
afterEach(() => resetPinKdfStateForTests());

describe("local key envelope", () => {
  it("round trip: the PIN opens K on this phone; the returned P opens it too (fingerprint shortcut)", async () => {
    const { keys } = phone();
    const k = freshKey();
    const pin = freshPin();
    const { envelope, pinKey } = await sealLocalKey(keys, k, pin);
    expect(envelope.v).toBe(4);
    expect(envelope.kdf).toMatchObject({ alg: "argon2id", m: 65536, t: 3, p: 1 });
    const back = parseLocalKeyEnvelope(serializeLocalKeyEnvelope(envelope));
    const opened = await openLocalKeyWithPin(keys, back, pin);
    expect(opened.key).toEqual(k);
    expect(opened.pinKey).toEqual(pinKey);
    expect(await openLocalKeyWithPinKey(keys, back, pinKey)).toEqual(k);
    // K never appears in the stored envelope.
    expect(serializeLocalKeyEnvelope(envelope)).not.toContain(bytesToBase64(k));
  }, T);

  it("a wrong PIN is AUTH_FAILED", async () => {
    const { keys } = phone();
    const { envelope } = await sealLocalKey(keys, freshKey(), freshPin());
    await expect(openLocalKeyWithPin(keys, envelope, freshPin())).rejects.toMatchObject({ code: "AUTH_FAILED" });
  }, T);

  it("right PIN but H's hardware key is gone → DEVICE_KEY_GONE (no crash), also when invalidated", async () => {
    const a = phone();
    const pin = freshPin();
    const { envelope } = await sealLocalKey(a.keys, freshKey(), pin);
    a.native!.invalidate(LOCAL_KEY_WRAP_ALIAS);
    await expect(openLocalKeyWithPin(a.keys, envelope, pin)).rejects.toMatchObject({ code: "DEVICE_KEY_GONE", detail: "KEY_INVALIDATED" });

    const b = phone();
    const sealed = await sealLocalKey(b.keys, freshKey(), pin);
    await b.keys.deleteKey(LOCAL_KEY_WRAP_ALIAS);
    await expect(openLocalKeyWithPin(b.keys, sealed.envelope, pin)).rejects.toMatchObject({ code: "DEVICE_KEY_GONE", detail: "KEY_NOT_FOUND" });
    await expect(openLocalKeyWithPinKey(b.keys, sealed.envelope, sealed.pinKey)).rejects.toMatchObject({ code: "DEVICE_KEY_GONE" });
  }, T);

  it("copied storage on another phone (its own key under the same alias) cannot open K, even with the right PIN", async () => {
    const mine = phone();
    const pin = freshPin();
    const { envelope, pinKey } = await sealLocalKey(mine.keys, freshKey(), pin);
    const thief = phone();
    await sealLocalKey(thief.keys, freshKey(), freshPin()); // thief phone has its own LOCAL_KEY_WRAP_ALIAS key
    const copied = parseLocalKeyEnvelope(serializeLocalKeyEnvelope(envelope));
    await expect(openLocalKeyWithPin(thief.keys, copied, pin)).rejects.toMatchObject({ code: "DEVICE_KEY_GONE" });
    await expect(openLocalKeyWithPinKey(thief.keys, copied, pinKey)).rejects.toMatchObject({ code: "DEVICE_KEY_GONE" });
  }, T);

  it("PIN change re-wraps only K: same H blob, same K, new salts; old PIN refused", async () => {
    const { keys } = phone();
    const k = freshKey();
    const oldPin = freshPin();
    const newPin = freshPin();
    const first = await sealLocalKey(keys, k, oldPin);
    const second = await rewrapLocalKey(keys, first.envelope, k, newPin);
    expect(second.envelope.hB64).toBe(first.envelope.hB64);
    expect(second.envelope.pinSaltB64).not.toBe(first.envelope.pinSaltB64);
    expect(second.envelope.kekSaltB64).not.toBe(first.envelope.kekSaltB64);
    expect(second.envelope.ciphertextB64).not.toBe(first.envelope.ciphertextB64);
    expect(second.pinKey).not.toEqual(first.pinKey);
    expect((await openLocalKeyWithPin(keys, second.envelope, newPin)).key).toEqual(k);
    await expect(openLocalKeyWithPin(keys, second.envelope, oldPin)).rejects.toMatchObject({ code: "AUTH_FAILED" });
    await expect(openLocalKeyWithPinKey(keys, second.envelope, first.pinKey)).rejects.toMatchObject({ code: "AUTH_FAILED" });
  }, T);

  it("KDF domains do not cross: HKDF info, H wrap vs identity wrap, and the KDF settings in the AAD", async () => {
    const { keys } = phone();
    const h = crypto.getRandomValues(new Uint8Array(32));
    const p = crypto.getRandomValues(new Uint8Array(32));
    const salt = crypto.getRandomValues(new Uint8Array(16));
    const kek = deriveLocalKek(h, p, salt);
    expect(deriveLocalKek(h, p, salt, LOCAL_KEK_INFO)).toEqual(kek);
    expect(deriveLocalKek(h, p, salt, "gdot/record/v1")).not.toEqual(kek);
    expect(deriveLocalKek(p, h, salt)).not.toEqual(kek); // H and P are not interchangeable

    // The identity-key wrap and the H wrap use different hardware keys and AADs.
    const idBlob = await new IdentityKeyProtector(keys).protect(crypto.getRandomValues(new Uint8Array(32)));
    const pin = freshPin();
    const { envelope } = await sealLocalKey(keys, freshKey(), pin);
    await expect(keys.unwrap(LOCAL_KEY_WRAP_ALIAS, idBlob.slice(4), LOCAL_H_AAD)).rejects.toBeTruthy();
    await expect(keys.unwrap(IDENTITY_WRAP_ALIAS, base64ToBytes(envelope.hB64), IDENTITY_KEY_AAD)).rejects.toBeTruthy();
    await expect(keys.unwrap(LOCAL_KEY_WRAP_ALIAS, base64ToBytes(envelope.hB64), IDENTITY_KEY_AAD)).rejects.toBeTruthy();

    // Tampering with the stored KDF settings breaks the AAD (no silent downgrade).
    const downgraded: LocalKeyEnvelope = { ...envelope, kdf: { alg: "argon2id", m: 32768, t: 3, p: 1, dkLen: 32 } };
    await expect(openLocalKeyWithPin(keys, downgraded, pin)).rejects.toMatchObject({ code: "AUTH_FAILED" });
  }, T);

  it("records the backend: native hardware, or software on a phone without secure hardware", async () => {
    const hw = phone();
    const sw = phone({ hardware: false });
    expect(localKeyBackend((await sealLocalKey(hw.keys, freshKey(), freshPin())).envelope)).toBe("native");
    const soft = await sealLocalKey(sw.keys, freshKey(), freshPin());
    expect(localKeyBackend(soft.envelope)).toBe("software");
  }, T);

  it("rejects corrupt envelopes and bad inputs", async () => {
    const { keys } = phone();
    const { envelope } = await sealLocalKey(keys, freshKey(), freshPin());
    expect(() => parseLocalKeyEnvelope("{")).toThrow();
    expect(() => parseLocalKeyEnvelope(JSON.stringify({ ...envelope, v: 3 }))).toThrow();
    expect(() => parseLocalKeyEnvelope(JSON.stringify({ ...envelope, kekSaltB64: bytesToBase64(new Uint8Array(3)) }))).toThrow();
    expect(() => parseLocalKeyEnvelope(JSON.stringify({ ...envelope, kdf: { alg: "argon2id", m: 1024, t: 1, p: 1, dkLen: 32 } }))).toThrow();
    await expect(sealLocalKey(keys, new Uint8Array(16), freshPin())).rejects.toBeTruthy();
    await expect(sealLocalKey(keys, freshKey(), "short")).rejects.toMatchObject({ code: "PIN_INVALID" });
  }, T);
});

describe("local key envelope: minimum KDF settings (round 10)", () => {
  const argon = (over: Record<string, unknown>) => ({ alg: "argon2id", m: 65536, t: 3, p: 1, dkLen: 32, ...over });
  const scryptKdf = (over: Record<string, unknown>) => ({ N: 2 ** 17, r: 8, p: 1, dkLen: 32, ...over });

  async function sealed() {
    const { keys } = phone();
    const pin = freshPin();
    const { envelope } = await sealLocalKey(keys, freshKey(), pin);
    return { keys, pin, envelope };
  }

  it.each([
    ["Argon2 memory below 32 MiB", argon({ m: 16 * 1024 })],
    ["Argon2 time cost below 3", argon({ t: 2 })],
    ["Argon2 parallelism 0", argon({ p: 0 })],
    ["Argon2 memory above the 256 MiB ceiling", argon({ m: 512 * 1024 })],
    ["Argon2 output not 32 bytes", argon({ dkLen: 16 })],
    ["scrypt N below 2^15", scryptKdf({ N: 2 ** 14 })],
    ["scrypt N = 2", scryptKdf({ N: 2 })],
    ["scrypt r below 8", scryptKdf({ r: 4 })],
    ["scrypt p 0", scryptKdf({ p: 0 })],
    ["scrypt memory above 256 MiB", scryptKdf({ N: 2 ** 18, r: 16 })],
  ])("parseLocalKeyEnvelope refuses %s", async (_name, kdf) => {
    const { envelope } = await sealed();
    expect(() => parseLocalKeyEnvelope(JSON.stringify({ ...envelope, kdf }))).toThrow(/Corrupt/);
  }, T);

  it("accepts exactly the floor (Argon2 32 MiB / t=3 and scrypt N=2^15) at parse time", async () => {
    const { envelope } = await sealed();
    expect(() => parseLocalKeyEnvelope(JSON.stringify({ ...envelope, kdf: argon({ m: 32 * 1024 }) }))).not.toThrow();
    expect(() => parseLocalKeyEnvelope(JSON.stringify({ ...envelope, kdf: scryptKdf({ N: 2 ** 15 }) }))).not.toThrow();
  }, T);

  it("an envelope edited down to the floor does not open (the settings are bound into the AAD), and never runs a weak KDF", async () => {
    const { keys, pin, envelope } = await sealed();
    const edited = parseLocalKeyEnvelope(JSON.stringify({ ...envelope, kdf: argon({ m: 32 * 1024 }) }));
    await expect(openLocalKeyWithPin(keys, edited, pin)).rejects.toMatchObject({ code: "AUTH_FAILED" });
  }, T);

  it("every open/rewrap entry point refuses a below-floor envelope that bypassed the parser", async () => {
    const { keys, pin, envelope } = await sealed();
    const weak = { ...envelope, kdf: argon({ m: 1024, t: 1 }) } as LocalKeyEnvelope;
    await expect(openLocalKeyWithPin(keys, weak, pin)).rejects.toMatchObject({ code: "UNKNOWN" });
    await expect(openLocalKeyWithPinKey(keys, weak, new Uint8Array(32))).rejects.toMatchObject({ code: "UNKNOWN" });
    await expect(rewrapLocalKey(keys, weak, freshKey(), freshPin())).rejects.toMatchObject({ code: "UNKNOWN" });
  }, T);
});
