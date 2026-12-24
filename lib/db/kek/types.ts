import nativeHardwareKeys, { type NativeKeyVaultBridge } from "gdot-hardware-keys";

import { textToBytes } from "@/lib/crypto/encoding";
import { type PinInput } from "@/lib/crypto/pin-kek";
import { type HardwareKeys } from "@/lib/identity/hardware-keys";
import { type Clock, type LockoutClock, type PinAttemptLimit } from "@/lib/crypto/pin-lockout";

export const AUTH_PROMPT = "Unlock Gdot Chat";

/** Stored values of SECURE_STORE_KEK_MODE_KEY ("biometric" = legacy pre-round-5 value, only honoured next to a PIN envelope). */
export const STORED_PIN = "pin";
export const STORED_PIN_BIOMETRIC = "pin_biometric";
export const STORED_LEGACY_BIOMETRIC = "biometric";

/** Fingerprint copy formats: "p2" = raw-byte P in gdot-hardware-keys; "p1" = legacy SecureStore "p1:" + hex(P). */
export const BIO_FORMAT_BYTES = "p2";
export const BIO_FORMAT_LEGACY = "p1";
export const BIO_PREFIX = "p1:";
export const BIO_SECRET_ALIAS = "gdot.db.bio.p2";

/**
 * App lock modes.
 *  - "pin":            PIN only.
 *  - "pin_biometric":  PIN + fingerprint shortcut (either unlocks).
 *  - "none":           no usable key (legacy biometric-only without envelope fails closed).
 */
export type LockMode = "none" | "pin" | "pin_biometric";

export type BiometricByteStore = {
  saveBiometricSecret(alias: string, secret: Uint8Array, promptTitle: string): Promise<void>;
  readBiometricSecret(alias: string, promptTitle: string): Promise<Uint8Array | null>;
  hasBiometricSecret(alias: string): Promise<boolean>;
  deleteBiometricSecret(alias: string): Promise<void>;
};

export type LocalKeyProtection = "hardware" | "software";

/** D-03 / SEC-09 Phase 2: opaque handle to the native DB-key vault, or fallback JS key bytes. */
export type DbUnlockCredential =
  | { kind: "vault"; handle: string }
  | { kind: "bytes"; bytes: Uint8Array };

/** Why the silent wipe ran: the Nth wrong PIN, or the duress PIN. */
export type SilentWipeReason = "attempt-limit" | "duress";

export type PinAttemptStatus = {
  failedCount: number;
  limit: PinAttemptLimit;
  attemptsLeft: number;
  waitMs: number;
};

export interface IKekManager {
  hasKek(): Promise<boolean>;
  getLockMode(): Promise<LockMode>;
  createKek(pin: PinInput, opts?: { biometric?: boolean }): Promise<{ biometricEnabled: boolean }>;
  getDbUnlockCredential?(opts?: { pin?: PinInput }): Promise<DbUnlockCredential>;
  getKeyBytesForDb?(opts?: { pin?: PinInput }): Promise<Uint8Array>;
  getPassphraseForDb(opts?: { pin?: PinInput }): Promise<string>;
  changePin(oldPin: PinInput, newPin: PinInput): Promise<{ biometricEnabled: boolean }>;
  enableBiometric(): Promise<void>;
  disableBiometric(): Promise<void>;
  canUseBiometric(): Promise<boolean>;
  getLocalKeyProtection(): Promise<LocalKeyProtection | null>;
  clearCachedPassphrase(): void;
  hasCachedPassphrase(): boolean;
  wipeKek(): Promise<void>;
  getPinAttemptStatus(): Promise<PinAttemptStatus>;
  getPinAttemptLimit(): Promise<PinAttemptLimit>;
  setPinAttemptLimit(limit: PinAttemptLimit): Promise<void>;
  setAttemptLimitHandler(handler: ((reason: SilentWipeReason) => Promise<unknown>) | null): void;
  setDuressPin(realPin: PinInput, duressPin: PinInput): Promise<void>;
  removeDuressPin(realPin: PinInput): Promise<void>;
  confirmPin(pin: PinInput): Promise<void>;
}

export type KekManagerDeps = {
  /** Monotonic lockout clock (default: native elapsedRealtime / mach_continuous_time). A plain
   *  `() => number` is read as monotonic ms in one fixed boot (tests). */
  clock?: Clock | LockoutClock;
  /** Hardware keys holding H (default: the app's, native module or software fallback). */
  hardwareKeys?: HardwareKeys;
  /** SEC-09 Phase 2: raw-byte biometric storage (default: gdot-hardware-keys when linked). */
  biometricByteStore?: BiometricByteStore | null;
  /** D-03 / SEC-09 Phase 2: native DB-key vault bridge (default: gdot-hardware-keys when linked). */
  nativeVault?: NativeKeyVaultBridge | null;
};

export function defaultBiometricByteStore(): BiometricByteStore | null {
  if (
    nativeHardwareKeys &&
    typeof nativeHardwareKeys.saveBiometricSecret === "function" &&
    typeof nativeHardwareKeys.readBiometricSecret === "function" &&
    typeof nativeHardwareKeys.hasBiometricSecret === "function" &&
    typeof nativeHardwareKeys.deleteBiometricSecret === "function"
  ) {
    const mod = nativeHardwareKeys;
    return {
      saveBiometricSecret: (a, s, p) => mod.saveBiometricSecret!(a, s, p),
      readBiometricSecret: (a, p) => mod.readBiometricSecret!(a, p),
      hasBiometricSecret: (a) => mod.hasBiometricSecret!(a),
      deleteBiometricSecret: (a) => mod.deleteBiometricSecret!(a),
    };
  }
  return null;
}

export function defaultNativeKeyVault(): NativeKeyVaultBridge | null {
  const m = nativeHardwareKeys as Partial<NativeKeyVaultBridge> | null;
  if (
    m &&
    typeof m.sealNewEnvelope === "function" &&
    typeof m.unlockWithPin === "function" &&
    typeof m.unlockWithLegacyPinKey === "function" &&
    typeof m.rewrapEnvelope === "function" &&
    typeof m.sealDuressRecord === "function" &&
    typeof m.saveVaultBiometricSecret === "function" &&
    typeof m.unlockWithBiometric === "function" &&
    typeof m.releaseVault === "function" &&
    typeof m.clearAllVaults === "function"
  ) {
    return m as NativeKeyVaultBridge;
  }
  return null;
}

export function pinInputsEqual(a: PinInput, b: PinInput): boolean {
  const ab = typeof a === "string" ? textToBytes(a) : Uint8Array.from(a);
  const bb = typeof b === "string" ? textToBytes(b) : Uint8Array.from(b);
  try {
    if (ab.length !== bb.length) return false;
    let diff = 0;
    for (let i = 0; i < ab.length; i++) diff |= ab[i]! ^ bb[i]!;
    return diff === 0;
  } finally {
    ab.fill(0);
    bb.fill(0);
  }
}

export function pinToOwnedBytes(pin: PinInput): Uint8Array {
  return typeof pin === "string" ? textToBytes(pin) : Uint8Array.from(pin);
}

export function isInvalidatedBiometricError(error: unknown): boolean {
  const m = (error instanceof Error ? error.message : String(error)).toLowerCase();
  return m.includes("invalidat") || m.includes("biometry changed") || m.includes("new biometric");
}
