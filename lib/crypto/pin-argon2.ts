/**
 * Phase 2 round 1 (D2): Argon2id for the app PIN → wrap key.
 *
 * iOS / Android: react-native-quick-crypto's native Argon2 (OpenSSL 3.6, runs off the JS
 * thread). A native failure is a hard error there — never @noble/hashes on a phone (it would
 * block the UI for many seconds at 64 MiB). Noble is used on web, in Node tests, and as the
 * test-vector reference (RFC 9106).
 */
import { devLog } from "@/lib/ui/logger";
import { argon2id as nobleArgon2id } from "@noble/hashes/argon2.js";
import { Platform } from "react-native";
import { argon2 as quickCryptoArgon2 } from "react-native-quick-crypto";

import { AppAuthError } from "@/lib/auth/app-auth-error";

export type PinArgon2Params = {
  alg: "argon2id";
  /** Memory in KiB. */
  m: number;
  /** Passes (iterations). */
  t: number;
  /** Parallelism (lanes). */
  p: number;
  dkLen: number;
};

/** Target: 64 MiB, t=3, p=1 (plan §7 / D2). */
export const PIN_ARGON2 = {
  alg: "argon2id",
  m: 64 * 1024,
  t: 3,
  p: 1,
  dkLen: 32,
} as const satisfies PinArgon2Params;

/** Slow-phone setting chosen by calibration, and the lowest a blob may ask for (floor). */
export const PIN_ARGON2_FLOOR = {
  alg: "argon2id",
  m: 32 * 1024,
  t: 3,
  p: 1,
  dkLen: 32,
} as const satisfies PinArgon2Params;

/** Upper bounds a stored blob may ask for (a corrupt / hostile blob must not exhaust memory). */
export const PIN_ARGON2_MAX = { m: 256 * 1024, t: 10, p: 4 } as const;

/** A 64 MiB wrap slower than this on this phone is redone at the 32 MiB floor. */
export const PIN_ARGON2_SLOW_MS = 1_600;

/** RFC 9106 Argon2 version 1.3. */
const ARGON2_VERSION = 0x13;

export type PinArgon2DeriveFn = (
  password: Uint8Array,
  salt: Uint8Array,
  params: PinArgon2Params,
) => Promise<Uint8Array>;

let deriveOverride: PinArgon2DeriveFn | null = null;

/** Test-only: inject a mock deriver. Pass null to clear. */
export function setPinArgon2DeriveForTests(fn: PinArgon2DeriveFn | null): void {
  deriveOverride = fn;
}

export function isNativePinArgon2Platform(os: string = Platform.OS): boolean {
  return os === "ios" || os === "android";
}

/** Throws AppAuthError("UNKNOWN") unless the params are argon2id within [floor, max]. */
export function validatePinArgon2Params(params: unknown): PinArgon2Params {
  const k = params as Partial<PinArgon2Params> | null;
  const int = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v);
  if (
    !k ||
    k.alg !== "argon2id" ||
    !int(k.m) ||
    !int(k.t) ||
    !int(k.p) ||
    !int(k.dkLen) ||
    k.m < PIN_ARGON2_FLOOR.m ||
    k.m > PIN_ARGON2_MAX.m ||
    k.t < PIN_ARGON2_FLOOR.t ||
    k.t > PIN_ARGON2_MAX.t ||
    k.p < 1 ||
    k.p > PIN_ARGON2_MAX.p ||
    k.dkLen !== 32
  ) {
    throw new AppAuthError("UNKNOWN", "Corrupt PIN-wrapped KEK");
  }
  return { alg: "argon2id", m: k.m, t: k.t, p: k.p, dkLen: k.dkLen };
}

/** RFC 9106 reference (pure JS). Web / tests / vectors only — never called on iOS / Android. */
export function deriveArgon2idNoble(
  password: Uint8Array,
  salt: Uint8Array,
  params: Pick<PinArgon2Params, "m" | "t" | "p" | "dkLen">,
  extra?: { secret?: Uint8Array; associatedData?: Uint8Array },
): Uint8Array {
  return nobleArgon2id(password, salt, {
    m: params.m,
    t: params.t,
    p: params.p,
    dkLen: params.dkLen,
    version: ARGON2_VERSION,
    ...(extra?.secret ? { key: extra.secret } : {}),
    ...(extra?.associatedData ? { personalization: extra.associatedData } : {}),
  });
}

type QuickArgon2Fn = (
  algorithm: string,
  params: {
    message: Uint8Array;
    nonce: Uint8Array;
    parallelism: number;
    tagLength: number;
    memory: number;
    passes: number;
    version?: number;
  },
  callback: (err: Error | null, result: Uint8Array) => void,
) => void;

/** Native Argon2id (quick-crypto / OpenSSL). Rejects when the module or OpenSSL KDF is missing. */
export function deriveArgon2idNative(
  password: Uint8Array,
  salt: Uint8Array,
  params: Pick<PinArgon2Params, "m" | "t" | "p" | "dkLen">,
): Promise<Uint8Array> {
  const argon2 = quickCryptoArgon2 as QuickArgon2Fn | undefined;
  return new Promise<Uint8Array>((resolve, reject) => {
    if (typeof argon2 !== "function") {
      reject(new Error("react-native-quick-crypto argon2 is unavailable"));
      return;
    }
    try {
      argon2(
        "argon2id",
        {
          message: password,
          nonce: salt,
          parallelism: params.p,
          tagLength: params.dkLen,
          memory: params.m,
          passes: params.t,
          version: ARGON2_VERSION,
        },
        (err, key) => {
          if (err || !key || key.length !== params.dkLen) {
            reject(err ?? new Error("Native argon2 failed"));
            return;
          }
          resolve(Uint8Array.from(key));
        },
      );
    } catch (e) {
      // HybridObject missing (old dev client) throws synchronously.
      reject(e instanceof Error ? e : new Error(String(e)));
    }
  });
}

/**
 * PIN → 32-byte wrap key with Argon2id. On iOS / Android only the native path is used; its
 * failure is AppAuthError("NATIVE_ARGON2_UNAVAILABLE"). Elsewhere native is tried, then noble.
 */
export async function derivePinArgon2Key(
  password: Uint8Array,
  salt: Uint8Array,
  params: PinArgon2Params,
): Promise<Uint8Array> {
  if (deriveOverride) return deriveOverride(password, salt, params);
  const native = isNativePinArgon2Platform();
  const t0 = Date.now();
  try {
    const key = await deriveArgon2idNative(password, salt, params);
    if (typeof __DEV__ !== "undefined" && __DEV__) {
      devLog(`[pin-argon2] native m=${params.m}KiB t=${params.t} ${Date.now() - t0}ms`);
    }
    return key;
  } catch (err) {
    if (native) {
      throw new AppAuthError("NATIVE_ARGON2_UNAVAILABLE", err instanceof Error ? err.message : undefined);
    }
  }
  return deriveArgon2idNoble(password, salt, params);
}
