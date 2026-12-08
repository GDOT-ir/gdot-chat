/**
 * Web build of pin-argon2: no native module, Argon2id from @noble/hashes (RFC 9106 reference).
 * Same exports as pin-argon2.ts.
 */
import { argon2id as nobleArgon2id } from "@noble/hashes/argon2.js";

import { AppAuthError } from "@/lib/auth/app-auth-error";

export type PinArgon2Params = { alg: "argon2id"; m: number; t: number; p: number; dkLen: number };

export const PIN_ARGON2 = { alg: "argon2id", m: 64 * 1024, t: 3, p: 1, dkLen: 32 } as const satisfies PinArgon2Params;
export const PIN_ARGON2_FLOOR = { alg: "argon2id", m: 32 * 1024, t: 3, p: 1, dkLen: 32 } as const satisfies PinArgon2Params;
export const PIN_ARGON2_MAX = { m: 256 * 1024, t: 10, p: 4 } as const;
export const PIN_ARGON2_SLOW_MS = 1_600;

export type PinArgon2DeriveFn = (password: Uint8Array, salt: Uint8Array, params: PinArgon2Params) => Promise<Uint8Array>;

let deriveOverride: PinArgon2DeriveFn | null = null;

export function setPinArgon2DeriveForTests(fn: PinArgon2DeriveFn | null): void {
  deriveOverride = fn;
}

export function isNativePinArgon2Platform(_os?: string): boolean {
  return false;
}

export function validatePinArgon2Params(params: unknown): PinArgon2Params {
  const k = params as Partial<PinArgon2Params> | null;
  const int = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v);
  if (
    !k || k.alg !== "argon2id" || !int(k.m) || !int(k.t) || !int(k.p) || !int(k.dkLen) ||
    k.m < PIN_ARGON2_FLOOR.m || k.m > PIN_ARGON2_MAX.m || k.t < PIN_ARGON2_FLOOR.t || k.t > PIN_ARGON2_MAX.t ||
    k.p < 1 || k.p > PIN_ARGON2_MAX.p || k.dkLen !== 32
  ) {
    throw new AppAuthError("UNKNOWN", "Corrupt PIN-wrapped KEK");
  }
  return { alg: "argon2id", m: k.m, t: k.t, p: k.p, dkLen: k.dkLen };
}

export function deriveArgon2idNoble(
  password: Uint8Array,
  salt: Uint8Array,
  params: Pick<PinArgon2Params, "m" | "t" | "p" | "dkLen">,
  extra?: { secret?: Uint8Array; associatedData?: Uint8Array },
): Uint8Array {
  return nobleArgon2id(password, salt, {
    m: params.m, t: params.t, p: params.p, dkLen: params.dkLen, version: 0x13,
    ...(extra?.secret ? { key: extra.secret } : {}),
    ...(extra?.associatedData ? { personalization: extra.associatedData } : {}),
  });
}

export function deriveArgon2idNative(
  _password: Uint8Array,
  _salt: Uint8Array,
  _params: Pick<PinArgon2Params, "m" | "t" | "p" | "dkLen">,
): Promise<Uint8Array> {
  return Promise.reject(new Error("no native argon2 on web"));
}

export async function derivePinArgon2Key(
  password: Uint8Array,
  salt: Uint8Array,
  params: PinArgon2Params,
): Promise<Uint8Array> {
  if (deriveOverride) return deriveOverride(password, salt, params);
  // Async variant yields to the event loop between blocks (web UI stays responsive).
  const { argon2idAsync } = await import("@noble/hashes/argon2.js");
  return argon2idAsync(password, salt, { m: params.m, t: params.t, p: params.p, dkLen: params.dkLen, version: 0x13 });
}
