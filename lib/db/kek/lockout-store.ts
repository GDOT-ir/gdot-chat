import { AppAuthError } from "@/lib/auth/app-auth-error";
import {
  attemptsLeft,
  parsePinAttemptLimit,
  parsePinLockoutState,
  PIN_ATTEMPT_LIMITS,
  registerPinSuccess,
  remainingLockoutMs,
  serializePinLockoutState,
  type LockoutTime,
  type PinAttemptLimit,
  type PinLockoutState,
} from "@/lib/crypto/pin-lockout";
import { SECURE_STORE_PIN_ATTEMPT_LIMIT_KEY, SECURE_STORE_PIN_LOCKOUT_KEY } from "../constants";
import { secureGet, secureSet } from "./secure-storage";
import type { PinAttemptStatus } from "./types";

export async function readLockoutRaw(): Promise<string | null> {
  return secureGet(SECURE_STORE_PIN_LOCKOUT_KEY);
}

export async function writeLockoutState(state: PinLockoutState): Promise<void> {
  await secureSet(SECURE_STORE_PIN_LOCKOUT_KEY, serializePinLockoutState(state));
}

export async function resetLockout(): Promise<void> {
  await writeLockoutState(registerPinSuccess());
}

export async function getPinAttemptLimit(): Promise<PinAttemptLimit> {
  return parsePinAttemptLimit(await secureGet(SECURE_STORE_PIN_ATTEMPT_LIMIT_KEY));
}

export async function setPinAttemptLimit(limit: PinAttemptLimit): Promise<void> {
  if (!(PIN_ATTEMPT_LIMITS as readonly number[]).includes(limit)) {
    throw new AppAuthError("UNKNOWN", "Unsupported attempt limit");
  }
  await secureSet(SECURE_STORE_PIN_ATTEMPT_LIMIT_KEY, String(limit));
}

export async function getPinAttemptStatus(now: LockoutTime): Promise<PinAttemptStatus> {
  const state = parsePinLockoutState(await readLockoutRaw());
  const limit = await getPinAttemptLimit();
  return {
    failedCount: state.failedCount,
    limit,
    attemptsLeft: attemptsLeft(state, limit),
    waitMs: remainingLockoutMs(state, now),
  };
}
