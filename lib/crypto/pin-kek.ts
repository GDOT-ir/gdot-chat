import { gcm } from "@noble/ciphers/aes.js";

import { AppAuthError } from "@/lib/auth/app-auth-error";
import { base64ToBytes, bytesToBase64, textToBytes } from "@/lib/crypto/encoding";
import {
  derivePinArgon2Key,
  PIN_ARGON2,
  PIN_ARGON2_FLOOR,
  PIN_ARGON2_SLOW_MS,
  validatePinArgon2Params,
  type PinArgon2Params,
} from "@/lib/crypto/pin-argon2";
import {
  derivePinScryptKey,
  type PinScryptParams,
} from "@/lib/crypto/pin-scrypt";
import { hexToBytes } from "@/lib/db/sql-utils";

export type { PinScryptParams } from "@/lib/crypto/pin-scrypt";
export type { PinArgon2Params } from "@/lib/crypto/pin-argon2";

/** Passphrase-style app PIN: min 8, max 128; letters/digits/symbols allowed. */
export const APP_PIN_MIN_LENGTH = 8;
export const APP_PIN_MAX_LENGTH = 128;

/**
 * Blob format version.
 * Absent or 1 = pre-native JS scrypt wraps (still unwrap with same params).
 * 2 = native/async scrypt wraps (still unwrapped; upgraded to 3 on the next unlock).
 * 3 = Argon2id wraps (Phase 2 round 1, D2); `kdf` carries alg + m/t/p.
 */
export const PIN_KEK_BLOB_VERSION = 3;
/** Version of scrypt wraps (written only when native Argon2 is missing on this build). */
export const PIN_KEK_SCRYPT_BLOB_VERSION = 2;

/**
 * Current scrypt parameters for PIN → wrap key.
 * N=2^17 targets ~0.5–2s natively on mid phones; memory ≈ 128·N·r ≈ 128 MiB.
 * Per-wrap params are stored so older blobs (e.g. N=2^15) still unlock.
 */
export const PIN_SCRYPT = {
  N: 2 ** 17,
  r: 8,
  p: 1,
  dkLen: 32,
} as const satisfies PinScryptParams;

/** Legacy default when blob omits kdf (pre-param blobs). */
export const PIN_SCRYPT_LEGACY = {
  N: 2 ** 15,
  r: 8,
  p: 1,
  dkLen: 32,
} as const satisfies PinScryptParams;

export const PIN_SALT_BYTES = 16;
export const PIN_NONCE_BYTES = 12;

const PIN_AAD = textToBytes("gdot-pin-kek-v1");

/** v3 AAD binds the KDF settings to the ciphertext. */
function argon2Aad(k: PinArgon2Params): Uint8Array {
  return textToBytes(`gdot-pin-kek-v3:argon2id:m=${k.m}:t=${k.t}:p=${k.p}`);
}

/**
 * Set once a wrap found native Argon2 missing (old dev client): later unlocks keep the scrypt v2
 * blob instead of trying to upgrade it on every unlock. Reset on app restart.
 */
let argon2KnownUnavailable = false;

export function isPinArgon2KnownUnavailable(): boolean {
  return argon2KnownUnavailable;
}

let calibrationClock: () => number = () => Date.now();

/** Test-only: clock used to time the Argon2 wrap (calibration). Pass null for Date.now. */
export function setPinKdfCalibrationClockForTests(fn: (() => number) | null): void {
  calibrationClock = fn ?? (() => Date.now());
}

/** Test-only. */
export function resetPinKdfStateForTests(): void {
  argon2KnownUnavailable = false;
  calibrationClock = () => Date.now();
}

export type PinKdf =
  | { kind: "argon2id"; params: PinArgon2Params }
  | { kind: "scrypt"; params: PinScryptParams };

/** SEC-09 Phase 2: PIN input may be a wipeable Uint8Array (numeric keypad) or string (passphrase/tests). */
export type PinInput = string | Uint8Array;

function copyPinBytes(pin: PinInput): Uint8Array {
  return typeof pin === "string" ? textToBytes(pin) : Uint8Array.from(pin);
}

export type PinWrappedKek = {
  saltB64: string;
  nonceB64: string;
  ciphertextB64: string;
  /** v3: Argon2id settings. v1/v2: scrypt settings; absent ⇒ PIN_SCRYPT_LEGACY. */
  kdf?: PinScryptParams | PinArgon2Params;
  /** Absent/1 = legacy JS scrypt; 2 = native scrypt; 3 = Argon2id. */
  v?: number;
};

export function validateAppPin(pin: PinInput): void {
  if (pin.length < APP_PIN_MIN_LENGTH) {
    throw new AppAuthError(
      "PIN_INVALID",
      `App PIN must be at least ${APP_PIN_MIN_LENGTH} characters`,
    );
  }
  if (pin.length > APP_PIN_MAX_LENGTH) {
    throw new AppAuthError(
      "PIN_INVALID",
      `App PIN must be at most ${APP_PIN_MAX_LENGTH} characters`,
    );
  }
}

/**
 * Round 10: floor and ceiling for scrypt settings read from storage (a blob or an envelope must
 * not ask for less work than the weakest setting the app ever wrote, nor for more memory than a
 * phone can give). Floor = the old v1 setting (N=2^15, r=8, p=1); memory 128·N·r ≤ 256 MiB.
 */
export const PIN_SCRYPT_FLOOR = { N: 2 ** 15, r: 8, p: 1, dkLen: 32 } as const;
export const PIN_SCRYPT_MAX = { N: 2 ** 18, r: 16, p: 4, memoryBytes: 256 * 1024 * 1024 } as const;

export function resolvePinScryptParams(blob: PinWrappedKek): PinScryptParams {
  if (!blob.kdf) return { ...PIN_SCRYPT_LEGACY };
  if ("alg" in blob.kdf) throw new AppAuthError("UNKNOWN", "Corrupt PIN-wrapped KEK");
  const { N, r, p, dkLen } = blob.kdf;
  if (
    !Number.isInteger(N) ||
    !Number.isInteger(r) ||
    !Number.isInteger(p) ||
    !Number.isInteger(dkLen) ||
    (N & (N - 1)) !== 0 ||
    N < PIN_SCRYPT_FLOOR.N ||
    N > PIN_SCRYPT_MAX.N ||
    r < PIN_SCRYPT_FLOOR.r ||
    r > PIN_SCRYPT_MAX.r ||
    p < PIN_SCRYPT_FLOOR.p ||
    p > PIN_SCRYPT_MAX.p ||
    128 * N * r > PIN_SCRYPT_MAX.memoryBytes ||
    dkLen !== PIN_SCRYPT_FLOOR.dkLen
  ) {
    throw new AppAuthError("UNKNOWN", "Corrupt PIN-wrapped KEK");
  }
  return { N, r, p, dkLen };
}

export function resolvePinKekVersion(blob: PinWrappedKek): number {
  if (blob.v === undefined) return 1;
  if (!Number.isInteger(blob.v) || blob.v < 1 || blob.v > PIN_KEK_BLOB_VERSION) {
    throw new AppAuthError("UNKNOWN", "Corrupt PIN-wrapped KEK");
  }
  return blob.v;
}

/** Which KDF opens this blob (validated: Argon2 floor / bounds, scrypt shape). */
export function resolvePinKdf(blob: PinWrappedKek): PinKdf {
  if (resolvePinKekVersion(blob) === 3) {
    return { kind: "argon2id", params: validatePinArgon2Params(blob.kdf) };
  }
  return { kind: "scrypt", params: resolvePinScryptParams(blob) };
}

export function pinScryptParamsMatch(
  a: PinScryptParams,
  b: PinScryptParams = PIN_SCRYPT,
): boolean {
  return a.N === b.N && a.r === b.r && a.p === b.p && a.dkLen === b.dkLen;
}

/**
 * True when the next successful unlock should re-wrap: every scrypt blob (v1/v2) is moved to
 * Argon2id; an Argon2id blob is kept as is (including the calibrated 32 MiB one). While native
 * Argon2 is known to be missing, a current scrypt v2 blob is kept.
 */
export function needsPinKdfUpgrade(blob: PinWrappedKek): boolean {
  const kdf = resolvePinKdf(blob);
  if (kdf.kind === "argon2id") return false;
  if (argon2KnownUnavailable) {
    return resolvePinKekVersion(blob) !== PIN_KEK_SCRYPT_BLOB_VERSION || !pinScryptParamsMatch(kdf.params, PIN_SCRYPT);
  }
  return true;
}

export type WrapKekOptions = {
  /** Clock for calibration (default Date.now, or the test clock). */
  now?: () => number;
};

/**
 * Wrap the KEK with the PIN. Default: Argon2id 64 MiB / t=3 / p=1; when that takes longer than
 * PIN_ARGON2_SLOW_MS on this phone, re-derived at the 32 MiB floor. When native Argon2 is missing
 * (old build), falls back to native scrypt v2 (never JS Argon2 on a phone). Passing scrypt params
 * writes a scrypt blob (tests / legacy).
 */
/**
 * PIN → 32-byte key for a NEW wrap (shared by the v3 PIN blob and the round-2 local key
 * envelope): Argon2id at `params`, dropped to the 32 MiB floor when this phone is slow
 * (> PIN_ARGON2_SLOW_MS), or native scrypt (PIN_SCRYPT) when native Argon2 is missing.
 */
export async function derivePinKeyCalibrated(
  pin: PinInput,
  salt: Uint8Array,
  params: PinArgon2Params = PIN_ARGON2,
  opts: WrapKekOptions = {},
): Promise<{ key: Uint8Array; kdf: PinKdf }> {
  const argon = validatePinArgon2Params(params);
  const now = opts.now ?? calibrationClock;
  let used: PinArgon2Params = argon;
  let key: Uint8Array;
  const pinBytes = copyPinBytes(pin);
  try {
    try {
      const t0 = now();
      key = await derivePinArgon2Key(pinBytes, salt, argon);
      if (now() - t0 > PIN_ARGON2_SLOW_MS && argon.m > PIN_ARGON2_FLOOR.m) {
        key.fill(0);
        used = { ...PIN_ARGON2_FLOOR };
        key = await derivePinArgon2Key(pinBytes, salt, used);
      }
    } catch (e) {
      if (e instanceof AppAuthError && e.code === "NATIVE_ARGON2_UNAVAILABLE") {
        argon2KnownUnavailable = true;
        const scrypt = { ...PIN_SCRYPT };
        return { key: await derivePinScryptKey(pinBytes, salt, scrypt), kdf: { kind: "scrypt", params: scrypt } };
      }
      throw e;
    }
    argon2KnownUnavailable = false;
    return { key, kdf: { kind: "argon2id", params: { ...used } } };
  } finally {
    pinBytes.fill(0);
  }
}

/** PIN → key with stored settings (unlock of an existing wrap). */
export async function derivePinKeyForKdf(pin: PinInput, salt: Uint8Array, kdf: PinKdf): Promise<Uint8Array> {
  const pinBytes = copyPinBytes(pin);
  try {
    return kdf.kind === "argon2id"
      ? await derivePinArgon2Key(pinBytes, salt, kdf.params)
      : await derivePinScryptKey(pinBytes, salt, kdf.params);
  } finally {
    pinBytes.fill(0);
  }
}

export async function wrapKekWithPin(
  kek: string | Uint8Array,
  pin: PinInput,
  params: PinScryptParams | PinArgon2Params = PIN_ARGON2,
  opts: WrapKekOptions = {},
): Promise<PinWrappedKek> {
  validateAppPin(pin);
  const ownedPlaintext = typeof kek === "string";
  const plaintext = ownedPlaintext ? hexToBytes(kek) : kek;
  try {
    if (plaintext.length !== 32) {
      throw new AppAuthError("UNKNOWN", "KEK must be 32 bytes");
    }
    if (!("alg" in params)) return await wrapWithScrypt(plaintext, pin, params);

    const salt = getSecureRandomBytes(PIN_SALT_BYTES);
    const nonce = getSecureRandomBytes(PIN_NONCE_BYTES);
    const derived = await derivePinKeyCalibrated(pin, salt, params, opts);
    try {
      if (derived.kdf.kind === "scrypt") {
        // Native Argon2 missing (old build): the scrypt key derived above is used as is.
        return {
          saltB64: bytesToBase64(salt),
          nonceB64: bytesToBase64(nonce),
          ciphertextB64: bytesToBase64(gcm(derived.key, nonce, PIN_AAD).encrypt(plaintext)),
          kdf: { ...derived.kdf.params },
          v: PIN_KEK_SCRYPT_BLOB_VERSION,
        };
      }
      const used = derived.kdf.params;
      const ciphertext = gcm(derived.key, nonce, argon2Aad(used)).encrypt(plaintext);
      return {
        saltB64: bytesToBase64(salt),
        nonceB64: bytesToBase64(nonce),
        ciphertextB64: bytesToBase64(ciphertext),
        kdf: { ...used },
        v: PIN_KEK_BLOB_VERSION,
      };
    } finally {
      derived.key.fill(0);
    }
  } finally {
    if (ownedPlaintext) plaintext.fill(0);
  }
}

async function wrapWithScrypt(
  plaintext: Uint8Array,
  pin: PinInput,
  params: PinScryptParams,
): Promise<PinWrappedKek> {
  const salt = getSecureRandomBytes(PIN_SALT_BYTES);
  const nonce = getSecureRandomBytes(PIN_NONCE_BYTES);
  const pinBytes = copyPinBytes(pin);
  let key: Uint8Array | null = null;
  try {
    key = await derivePinScryptKey(pinBytes, salt, params);
    const ciphertext = gcm(key, nonce, PIN_AAD).encrypt(plaintext);
    return {
      saltB64: bytesToBase64(salt),
      nonceB64: bytesToBase64(nonce),
      ciphertextB64: bytesToBase64(ciphertext),
      kdf: { ...params },
      v: PIN_KEK_SCRYPT_BLOB_VERSION,
    };
  } finally {
    pinBytes.fill(0);
    key?.fill(0);
  }
}

/** SEC-09 Phase 2: unwrap legacy PIN-wrapped KEK directly to raw 32-byte Uint8Array (no hex string). */
export async function unwrapKekWithPinBytes(
  blob: PinWrappedKek,
  pin: PinInput,
): Promise<Uint8Array> {
  validateAppPin(pin);
  const salt = base64ToBytes(blob.saltB64);
  const nonce = base64ToBytes(blob.nonceB64);
  const ciphertext = base64ToBytes(blob.ciphertextB64);
  if (salt.length !== PIN_SALT_BYTES || nonce.length !== PIN_NONCE_BYTES) {
    throw new AppAuthError("UNKNOWN", "Corrupt PIN-wrapped KEK");
  }
  const kdf = resolvePinKdf(blob);
  const key = await derivePinKeyForKdf(pin, salt, kdf);
  try {
    const cipher = gcm(key, nonce, kdf.kind === "argon2id" ? argon2Aad(kdf.params) : PIN_AAD);
    return cipher.decrypt(ciphertext);
  } catch {
    throw new AppAuthError("AUTH_FAILED");
  } finally {
    key.fill(0);
  }
}

export async function unwrapKekWithPin(
  blob: PinWrappedKek,
  pin: PinInput,
): Promise<string> {
  const plaintext = await unwrapKekWithPinBytes(blob, pin);
  try {
    return bytesToHex(plaintext);
  } finally {
    plaintext.fill(0);
  }
}

export function serializePinWrappedKek(blob: PinWrappedKek): string {
  return JSON.stringify(blob);
}

export function parsePinWrappedKek(raw: string): PinWrappedKek {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new AppAuthError("UNKNOWN", "Corrupt PIN-wrapped KEK");
  }
  if (
    !parsed ||
    typeof parsed !== "object" ||
    typeof (parsed as PinWrappedKek).saltB64 !== "string" ||
    typeof (parsed as PinWrappedKek).nonceB64 !== "string" ||
    typeof (parsed as PinWrappedKek).ciphertextB64 !== "string"
  ) {
    throw new AppAuthError("UNKNOWN", "Corrupt PIN-wrapped KEK");
  }
  const blob = parsed as PinWrappedKek;
  resolvePinKdf(blob); // validates version + KDF settings (Argon2 floor / bounds)
  return blob;
}

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function getSecureRandomBytes(n: number): Uint8Array {
  const out = new Uint8Array(n);
  if (typeof globalThis.crypto?.getRandomValues === "function") {
    globalThis.crypto.getRandomValues(out);
    return out;
  }
  throw new AppAuthError("UNKNOWN", "Secure random source is unavailable");
}
