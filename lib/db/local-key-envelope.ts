/**
 * Phase 2 round 2 (D3): the SQLCipher key K is bound to THIS phone's hardware AND the app PIN.
 *
 *   P   = Argon2id(PIN, pinSalt)                       (scrypt only on builds without native Argon2)
 *   H   = 32 random bytes, stored only wrapped by a non-exportable hardware key
 *         (HardwareKeys alias LOCAL_KEY_WRAP_ALIAS: Secure Enclave / StrongBox / TEE,
 *         unlocked-device-required; SOFTWARE backend only on phones without secure hardware)
 *   KEK = HKDF-SHA256(ikm = H ‖ P, salt = kekSalt, info = "gdot/local-kek/v3")
 *   env = AES-256-GCM(KEK, K)   AAD binds the envelope version and the PIN KDF settings
 *
 * K itself never changes (no PRAGMA rekey): a PIN change re-derives P and re-wraps only K, H
 * stays. A copy of the SecureStore/DB bytes is useless on another phone (no H) and useless on
 * this phone without the PIN (no P). The fingerprint shortcut stores P (never K) behind a
 * Strong biometric; it still needs this phone's H.
 */
import { gcm } from "@noble/ciphers/aes.js";
import { hkdf } from "@noble/hashes/hkdf.js";
import { sha256 } from "@noble/hashes/sha2.js";

import { AppAuthError } from "@/lib/auth/app-auth-error";
import { base64ToBytes, bytesToBase64, textToBytes } from "@/lib/crypto/encoding";
import { validatePinArgon2Params, type PinArgon2Params } from "@/lib/crypto/pin-argon2";
import {
  derivePinKeyCalibrated,
  derivePinKeyForKdf,
  isPinArgon2KnownUnavailable,
  PIN_SALT_BYTES,
  PIN_NONCE_BYTES,
  resolvePinScryptParams,
  validateAppPin,
  type PinInput,
  type PinKdf,
  type PinScryptParams,
  type WrapKekOptions,
} from "@/lib/crypto/pin-kek";
import { HardwareKeyError, HardwareKeys, LOCAL_KEY_WRAP_ALIAS, type BackendKind } from "@/lib/identity/hardware-keys";

import { dummyDuressRecord, makeDuressRecord, matchesDuress, type DuressRecord } from "./duress-verifier";

export const LOCAL_KEY_ENVELOPE_VERSION = 4;
/** Hardware wrap key for H (distinct from the identity wrap key and the DSK). */
export { LOCAL_KEY_WRAP_ALIAS };
/** HKDF info of the local KEK (domain separation from record cipher / identity wrap / MIK). */
export const LOCAL_KEK_INFO = "gdot/local-kek/v3";
/** AAD of the hardware wrap of H. */
export const LOCAL_H_AAD = textToBytes("gdot/local-h/v1");
export const LOCAL_H_BYTES = 32;
export const LOCAL_KEK_SALT_BYTES = 16;
export const DB_KEY_BYTES = 32;

export type LocalKeyEnvelope = {
  v: typeof LOCAL_KEY_ENVELOPE_VERSION;
  /** PIN KDF settings (Argon2id; scrypt only when native Argon2 is missing). */
  kdf: PinArgon2Params | PinScryptParams;
  pinSaltB64: string;
  kekSaltB64: string;
  /** HardwareKeys blob of H (records which backend made it). */
  hB64: string;
  nonceB64: string;
  ciphertextB64: string;
};

function kdfOf(env: Pick<LocalKeyEnvelope, "kdf">): PinKdf {
  if (env.kdf && typeof env.kdf === "object" && "alg" in env.kdf) {
    return { kind: "argon2id", params: validatePinArgon2Params(env.kdf) };
  }
  return {
    kind: "scrypt",
    params: resolvePinScryptParams({ saltB64: "", nonceB64: "", ciphertextB64: "", kdf: env.kdf }),
  };
}

function kdfLabel(kdf: PinKdf): string {
  return kdf.kind === "argon2id"
    ? `argon2id:m=${kdf.params.m}:t=${kdf.params.t}:p=${kdf.params.p}`
    : `scrypt:N=${kdf.params.N}:r=${kdf.params.r}:p=${kdf.params.p}`;
}

function envelopeAad(kdf: PinKdf): Uint8Array {
  return textToBytes(`gdot/local-key-env/v${LOCAL_KEY_ENVELOPE_VERSION}:${kdfLabel(kdf)}`);
}

/** KEK = HKDF-SHA256(H ‖ P, kekSalt, LOCAL_KEK_INFO). */
export function deriveLocalKek(h: Uint8Array, p: Uint8Array, kekSalt: Uint8Array, info: string = LOCAL_KEK_INFO): Uint8Array {
  if (h.length !== LOCAL_H_BYTES || p.length < 32) throw new AppAuthError("UNKNOWN", "Bad local KEK inputs");
  const ikm = new Uint8Array(h.length + p.length);
  ikm.set(h, 0);
  ikm.set(p, h.length);
  try {
    return hkdf(sha256, ikm, kekSalt, textToBytes(info), 32);
  } finally {
    ikm.fill(0);
  }
}

function random(n: number): Uint8Array {
  const out = new Uint8Array(n);
  if (typeof globalThis.crypto?.getRandomValues !== "function") {
    throw new AppAuthError("UNKNOWN", "Secure random source is unavailable");
  }
  globalThis.crypto.getRandomValues(out);
  return out;
}

/** Any failure to get H back on this phone: the key is gone (wiped, invalidated, other phone). */
async function unwrapH(keys: HardwareKeys, env: LocalKeyEnvelope): Promise<Uint8Array> {
  let h: Uint8Array;
  try {
    h = await keys.unwrap(LOCAL_KEY_WRAP_ALIAS, base64ToBytes(env.hB64), LOCAL_H_AAD);
  } catch (e) {
    const why = e instanceof HardwareKeyError ? e.code : "UNWRAP_FAILED";
    throw new AppAuthError("DEVICE_KEY_GONE", undefined, why);
  }
  if (h.length !== LOCAL_H_BYTES) throw new AppAuthError("DEVICE_KEY_GONE", undefined, "BAD_BLOB");
  return h;
}

function seal(kdf: PinKdf, h: Uint8Array, p: Uint8Array, k: Uint8Array, pinSalt: Uint8Array, hBlob: string): LocalKeyEnvelope {
  const kekSalt = random(LOCAL_KEK_SALT_BYTES);
  const nonce = random(PIN_NONCE_BYTES);
  const kek = deriveLocalKek(h, p, kekSalt);
  try {
    return {
      v: LOCAL_KEY_ENVELOPE_VERSION,
      kdf: { ...kdf.params },
      pinSaltB64: bytesToBase64(pinSalt),
      kekSaltB64: bytesToBase64(kekSalt),
      hB64: hBlob,
      nonceB64: bytesToBase64(nonce),
      ciphertextB64: bytesToBase64(gcm(kek, nonce, envelopeAad(kdf)).encrypt(k)),
    };
  } finally {
    kek.fill(0);
  }
}

function open(env: LocalKeyEnvelope, h: Uint8Array, p: Uint8Array): Uint8Array {
  const kdf = kdfOf(env);
  const kek = deriveLocalKek(h, p, base64ToBytes(env.kekSaltB64));
  try {
    const k = gcm(kek, base64ToBytes(env.nonceB64), envelopeAad(kdf)).decrypt(base64ToBytes(env.ciphertextB64));
    if (k.length !== DB_KEY_BYTES) throw new Error("bad length");
    return k;
  } catch {
    throw new AppAuthError("AUTH_FAILED");
  } finally {
    kek.fill(0);
  }
}

export type SealedLocalKey = {
  envelope: LocalKeyEnvelope;
  /** P for the optional fingerprint shortcut (caller stores it behind a Strong biometric or drops it). */
  pinKey: Uint8Array;
};

/** New envelope for DB key `k`: fresh H on this phone's hardware key, P from the PIN. */
export async function sealLocalKey(
  keys: HardwareKeys,
  k: Uint8Array,
  pin: PinInput,
  opts: WrapKekOptions = {},
): Promise<SealedLocalKey> {
  validateAppPin(pin);
  if (k.length !== DB_KEY_BYTES) throw new AppAuthError("UNKNOWN", "DB key must be 32 bytes");
  const h = random(LOCAL_H_BYTES);
  try {
    const hBlob = bytesToBase64(await keys.wrap(LOCAL_KEY_WRAP_ALIAS, h, LOCAL_H_AAD));
    const pinSalt = random(PIN_SALT_BYTES);
    const { key: p, kdf } = await derivePinKeyCalibrated(pin, pinSalt, undefined, opts);
    return { envelope: seal(kdf, h, p, k, pinSalt, hBlob), pinKey: p };
  } finally {
    h.fill(0);
  }
}

/** PIN unlock. Throws DEVICE_KEY_GONE (H unusable on this phone) or AUTH_FAILED (wrong PIN). */
export async function openLocalKeyWithPin(
  keys: HardwareKeys,
  env: LocalKeyEnvelope,
  pin: PinInput,
): Promise<{ key: Uint8Array; pinKey: Uint8Array }> {
  validateAppPin(pin);
  const kdf = kdfOf(env);
  // H first: a phone whose secure key is gone gets that clear state, not "wrong PIN".
  const h = await unwrapH(keys, env);
  try {
    const p = await derivePinKeyForKdf(pin, base64ToBytes(env.pinSaltB64), kdf);
    return { key: open(env, h, p), pinKey: p };
  } finally {
    h.fill(0);
  }
}

export type LocalKeyPinCheck = { kind: "real"; key: Uint8Array; pinKey: Uint8Array } | { kind: "duress" };

/**
 * Phase 2 round 4: PIN unlock that also recognises the duress PIN, with ONE KDF pass. The real
 * envelope open and the duress tag are both computed for every PIN (with a dummy record when
 * none is stored), so the work does not depend on which PIN was typed. Throws AUTH_FAILED for a
 * PIN that is neither, DEVICE_KEY_GONE when H is unusable.
 */
export async function checkLocalKeyPin(
  keys: HardwareKeys,
  env: LocalKeyEnvelope,
  pin: PinInput,
  duress: DuressRecord | null,
): Promise<LocalKeyPinCheck> {
  validateAppPin(pin);
  const kdf = kdfOf(env);
  const h = await unwrapH(keys, env);
  try {
    const p = await derivePinKeyForKdf(pin, base64ToBytes(env.pinSaltB64), kdf);
    let key: Uint8Array | null = null;
    try {
      key = open(env, h, p);
    } catch {
      key = null;
    }
    const isDuress = matchesDuress(duress ?? dummyDuressRecord(), h, p);
    if (key) return { kind: "real", key, pinKey: p };
    p.fill(0);
    if (isDuress) return { kind: "duress" };
    throw new AppAuthError("AUTH_FAILED");
  } finally {
    h.fill(0);
  }
}

/**
 * Duress record for `duressPin`, derived with this envelope's pin salt and KDF settings (so the
 * unlock needs one KDF pass). Refuses a PIN that opens the envelope (it is the real PIN).
 */
export async function sealDuressRecord(keys: HardwareKeys, env: LocalKeyEnvelope, duressPin: PinInput): Promise<DuressRecord> {
  validateAppPin(duressPin);
  const h = await unwrapH(keys, env);
  try {
    const p = await derivePinKeyForKdf(duressPin, base64ToBytes(env.pinSaltB64), kdfOf(env));
    try {
      let opens = false;
      try {
        open(env, h, p).fill(0);
        opens = true;
      } catch {
        opens = false;
      }
      if (opens) throw new AppAuthError("DURESS_PIN_INVALID");
      return makeDuressRecord(h, p);
    } finally {
      p.fill(0);
    }
  } finally {
    h.fill(0);
  }
}

/** Does this P (from a PIN derived with env's salt/settings) match the duress record? */
export async function pinKeyMatchesDuress(keys: HardwareKeys, env: LocalKeyEnvelope, pinKey: Uint8Array, duress: DuressRecord): Promise<boolean> {
  const h = await unwrapH(keys, env);
  try {
    return matchesDuress(duress, h, pinKey);
  } finally {
    h.fill(0);
  }
}

/** Fingerprint-shortcut unlock with a stored P (still needs this phone's H). */
export async function openLocalKeyWithPinKey(keys: HardwareKeys, env: LocalKeyEnvelope, pinKey: Uint8Array): Promise<Uint8Array> {
  kdfOf(env);
  const h = await unwrapH(keys, env);
  try {
    return open(env, h, pinKey);
  } finally {
    h.fill(0);
  }
}

/**
 * PIN change / KDF upgrade: same H blob, same K, new P (new salt) and new KEK salt. Only K is
 * re-wrapped; the hardware key and H are untouched.
 */
export async function rewrapLocalKey(
  keys: HardwareKeys,
  env: LocalKeyEnvelope,
  k: Uint8Array,
  newPin: PinInput,
  opts: WrapKekOptions & {
    /**
     * Round 4: keep the pin salt and KDF settings (PIN change). The duress verifier is derived
     * with them, so a duress PIN stays valid across a PIN change (one KDF pass per attempt).
     */
    keepPinKdf?: boolean;
  } = {},
): Promise<SealedLocalKey> {
  validateAppPin(newPin);
  kdfOf(env); // round 10: an envelope below the KDF floor is refused here too, never re-sealed
  const h = await unwrapH(keys, env);
  try {
    const keep = opts.keepPinKdf === true;
    const pinSalt = keep ? base64ToBytes(env.pinSaltB64) : random(PIN_SALT_BYTES);
    const { key: p, kdf } = keep
      ? { key: await derivePinKeyForKdf(newPin, pinSalt, kdfOf(env)), kdf: kdfOf(env) }
      : await derivePinKeyCalibrated(newPin, pinSalt, undefined, opts);
    return { envelope: seal(kdf, h, p, k, pinSalt, env.hB64), pinKey: p };
  } finally {
    h.fill(0);
  }
}

/** True when the next PIN unlock should re-derive P with Argon2id (scrypt envelope, Argon2 now available). */
export function localKeyNeedsKdfUpgrade(env: LocalKeyEnvelope): boolean {
  return kdfOf(env).kind === "scrypt" && !isPinArgon2KnownUnavailable();
}

/** Round 4: the duress verifier needs Argon2id envelopes (a later scrypt → Argon2 upgrade changes the pin salt). */
export function localKeyUsesArgon2(env: LocalKeyEnvelope): boolean {
  return kdfOf(env).kind === "argon2id";
}

/** Which backend holds H ("software" = phone without secure hardware: weaker protection). */
export function localKeyBackend(env: LocalKeyEnvelope): BackendKind | null {
  try {
    return HardwareKeys.blobBackend(base64ToBytes(env.hB64));
  } catch {
    return null;
  }
}

export function serializeLocalKeyEnvelope(env: LocalKeyEnvelope): string {
  return JSON.stringify(env);
}

export function parseLocalKeyEnvelope(raw: string): LocalKeyEnvelope {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new AppAuthError("UNKNOWN", "Corrupt local key envelope");
  }
  const e = parsed as LocalKeyEnvelope;
  if (
    !e ||
    typeof e !== "object" ||
    e.v !== LOCAL_KEY_ENVELOPE_VERSION ||
    ![e.pinSaltB64, e.kekSaltB64, e.hB64, e.nonceB64, e.ciphertextB64].every((x) => typeof x === "string") ||
    !e.kdf ||
    typeof e.kdf !== "object"
  ) {
    throw new AppAuthError("UNKNOWN", "Corrupt local key envelope");
  }
  kdfOf(e);
  if (
    base64ToBytes(e.pinSaltB64).length !== PIN_SALT_BYTES ||
    base64ToBytes(e.kekSaltB64).length !== LOCAL_KEK_SALT_BYTES ||
    base64ToBytes(e.nonceB64).length !== PIN_NONCE_BYTES
  ) {
    throw new AppAuthError("UNKNOWN", "Corrupt local key envelope");
  }
  return e;
}
