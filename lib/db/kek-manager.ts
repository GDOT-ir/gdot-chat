import * as SecureStore from "expo-secure-store";
import { getRandomBytes } from "expo-crypto";
import nativeHardwareKeys, { type NativeKeyVaultBridge } from "gdot-hardware-keys";

import { AppAuthError } from "@/lib/auth/app-auth-error";
import {
  assertStrongBiometricForSecureStore,
  getBiometricCapability,
  mapSecureStoreAuthError,
} from "@/lib/auth/biometric-capability";
import { textToBytes } from "@/lib/crypto/encoding";
import { validateAppPin, type PinInput } from "@/lib/crypto/pin-kek";
import { appHardwareKeys } from "@/lib/identity/app-hardware-keys";
import { LOCAL_ERA_ALIAS, LOCAL_KEY_WRAP_ALIAS, type HardwareKeys } from "@/lib/identity/hardware-keys";
import { appLockoutClock } from "@/lib/crypto/monotonic-clock";
import {
  assertPinUnlockAllowed,
  attemptsLeft,
  normalizePinLockoutState,
  parsePinAttemptLimit,
  parsePinLockoutState,
  PIN_ATTEMPT_LIMITS,
  registerPinFailure,
  registerPinSuccess,
  remainingLockoutMs,
  serializePinLockoutState,
  type LockoutClock,
  type LockoutTime,
  type PinAttemptLimit,
  type Clock,
} from "@/lib/crypto/pin-lockout";
import {
  SECURE_STORE_DURESS_KEY,
  SECURE_STORE_KEK_BIO_FORMAT_KEY,
  SECURE_STORE_KEK_KEY,
  SECURE_STORE_LOCK_PREFS_KEY,
  SECURE_STORE_KEK_MODE_KEY,
  SECURE_STORE_KEK_PRESENT_KEY,
  SECURE_STORE_PIN_ATTEMPT_LIMIT_KEY,
  SECURE_STORE_PIN_LOCKOUT_KEY,
  SECURE_STORE_LOCAL_KEY_ENVELOPE_KEY,
  SECURE_STORE_PIN_WRAPPED_KEK_KEY,
} from "./constants";
import { dummyDuressRecord, parseDuressRecord, serializeDuressRecord, type DuressRecord } from "./duress-verifier";
import {
  checkLocalKeyPin,
  localKeyBackend,
  localKeyNeedsKdfUpgrade,
  localKeyUsesArgon2,
  openLocalKeyWithPinKey,
  pinKeyMatchesDuress,
  sealDuressRecord,
  parseLocalKeyEnvelope,
  rewrapLocalKey,
  sealLocalKey,
  serializeLocalKeyEnvelope,
  type LocalKeyEnvelope,
} from "./local-key-envelope";
import { bytesToHex, hexToBytes } from "./sql-utils";

const AUTH_PROMPT = "Unlock Gdot Chat";

/**
 * App lock. The app PIN is REQUIRED for everyone. Phase 2 round 2 (D3): the DB key K is stored
 * only as a LocalKeyEnvelope = AES-GCM(HKDF(H ‖ Argon2id(PIN)), K), where H is held by this
 * phone's hardware key — see lib/db/local-key-envelope.ts. Fingerprint is an optional shortcut:
 * a Strong-biometric SecureStore copy of P (the Argon2id output, never K), which still needs H.
 *  - "pin":            PIN only.
 *  - "pin_biometric":  PIN + fingerprint shortcut (either unlocks).
 *
 * SEC-09: the legacy pre-round-5 fingerprint-only mode ("biometric_only", stored "biometric"
 * without a PIN envelope) is gone. Such a leftover state FAILS CLOSED: it resolves to "none"
 * (no usable key) and is never unlocked without a PIN.
 *
 * P2-20: the legacy pre-round-2 PIN-only blob (SECURE_STORE_PIN_WRAPPED_KEK_KEY, gdot.db.kek.pin)
 * unlock fallback has been removed completely. KekManager only ever unlocks from the hardware-bound
 * LocalKeyEnvelope (gdot.db.key.env); any leftover gdot.db.kek.pin without an envelope is refused
 * unconditionally with DEVICE_KEY_GONE (without counting a wrong PIN or writing anything), while
 * writeEnvelope() and wipeKek() still delete any leftover key. An old fingerprint copy that holds
 * K itself next to an envelope is never read again in "pin_biometric" mode (PIN_UPGRADE_REQUIRED);
 * the next PIN unlock replaces it with a P copy (one fingerprint prompt) or turns the shortcut off.
 */
export type LockMode = "none" | "pin" | "pin_biometric";

/** Stored values of SECURE_STORE_KEK_MODE_KEY ("biometric" = legacy pre-round-5 value, only honoured next to a PIN envelope). */
const STORED_PIN = "pin";
const STORED_PIN_BIOMETRIC = "pin_biometric";
const STORED_LEGACY_BIOMETRIC = "biometric";
/** Fingerprint copy formats: "p2" = raw-byte P in gdot-hardware-keys; "p1" = legacy SecureStore "p1:" + hex(P). */
const BIO_FORMAT_BYTES = "p2";
const BIO_FORMAT_LEGACY = "p1";
const BIO_PREFIX = "p1:";
export const BIO_SECRET_ALIAS = "gdot.db.bio.p2";

export type BiometricByteStore = {
  saveBiometricSecret(alias: string, secret: Uint8Array, promptTitle: string): Promise<void>;
  readBiometricSecret(alias: string, promptTitle: string): Promise<Uint8Array | null>;
  hasBiometricSecret(alias: string): Promise<boolean>;
  deleteBiometricSecret(alias: string): Promise<void>;
};

function defaultBiometricByteStore(): BiometricByteStore | null {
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

function pinInputsEqual(a: PinInput, b: PinInput): boolean {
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

export type LocalKeyProtection = "hardware" | "software";

/** D-03 / SEC-09 Phase 2: opaque handle to the native DB-key vault, or fallback JS key bytes. */
export type DbUnlockCredential =
  | { kind: "vault"; handle: string }
  | { kind: "bytes"; bytes: Uint8Array };

function defaultNativeKeyVault(): NativeKeyVaultBridge | null {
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

function pinToOwnedBytes(pin: PinInput): Uint8Array {
  return typeof pin === "string" ? textToBytes(pin) : Uint8Array.from(pin);
}

export interface IKekManager {
  hasKek(): Promise<boolean>;
  getLockMode(): Promise<LockMode>;
  /**
   * New DB key, sealed by this phone's hardware key + `pin`. With `biometric: true` and a usable
   * Strong biometric the fingerprint shortcut is added as well (one prompt); if that fails the
   * PIN-only lock stays.
   */
  createKek(pin: PinInput, opts?: { biometric?: boolean }): Promise<{ biometricEnabled: boolean }>;
  /** D-03 / SEC-09 Phase 2: unwrap to a native key-vault handle (preferred) or fallback JS bytes. */
  getDbUnlockCredential?(opts?: { pin?: PinInput }): Promise<DbUnlockCredential>;
  /** SEC-09 Phase 2: unwrap to a fresh 32-byte Uint8Array copy (no JS hex string). Caller zeroes in finally. */
  getKeyBytesForDb?(opts?: { pin?: PinInput }): Promise<Uint8Array>;
  /** Unwrap with the PIN when given; without it, use the fingerprint shortcut if enabled. */
  getPassphraseForDb(opts?: { pin?: PinInput }): Promise<string>;
  /**
   * Change the app PIN: checks `oldPin` (counts toward the PIN lockout), then re-wraps only the
   * DB key (same K, same hardware secret). The fingerprint copy is renewed (one prompt) or
   * turned off when that fails.
   */
  changePin(oldPin: PinInput, newPin: PinInput): Promise<{ biometricEnabled: boolean }>;
  /** Add the fingerprint shortcut (must be unlocked; one biometric prompt). */
  enableBiometric(): Promise<void>;
  /** Remove the fingerprint shortcut; the PIN keeps working. Refused without a PIN. */
  disableBiometric(): Promise<void>;
  /** Is a Strong biometric usable on this phone right now? */
  canUseBiometric(): Promise<boolean>;
  /** Where the hardware half of the DB key lives (null = not sealed yet / legacy blob). */
  getLocalKeyProtection(): Promise<LocalKeyProtection | null>;
  clearCachedPassphrase(): void;
  /** True when an unwrapped passphrase is held in memory (warm session). */
  hasCachedPassphrase(): boolean;
  wipeKek(): Promise<void>;
  /** Wrong-PIN attempts so far, the limit, attempts left and the current wait (lock screen). */
  getPinAttemptStatus(): Promise<PinAttemptStatus>;
  /** Wipe after this many wrong PINs (5 / 10 / 20; D4). */
  getPinAttemptLimit(): Promise<PinAttemptLimit>;
  setPinAttemptLimit(limit: PinAttemptLimit): Promise<void>;
  /**
   * Called once when the attempt limit is reached, after the local key is already destroyed:
   * the full wipe (signed self-removal when online, then the destructive sign-out).
   */
  setAttemptLimitHandler(handler: ((reason: SilentWipeReason) => Promise<unknown>) | null): void;
  /**
   * Round 4 (D5 = A): set or replace the duress PIN. Needs the real app PIN (checked like any
   * unlock: counts toward the limit, and the duress PIN itself wipes). The duress PIN must differ
   * from the app PIN. Whether one is set is not stored anywhere readable.
   */
  setDuressPin(realPin: PinInput, duressPin: PinInput): Promise<void>;
  /** Replace the duress record with a random one (needs the real app PIN). */
  removeDuressPin(realPin: PinInput): Promise<void>;
  /**
   * Phase 3 round 1b: re-check the app PIN before a sensitive action (sending the chat history to
   * another device). Same rules as an unlock — counts toward the lockout and the attempt limit, and
   * the duress PIN wipes silently — but nothing else changes. Throws on a wrong PIN.
   */
  confirmPin(pin: PinInput): Promise<void>;
}

/** Why the silent wipe ran: the Nth wrong PIN, or the duress PIN. */
export type SilentWipeReason = "attempt-limit" | "duress";

export type PinAttemptStatus = {
  failedCount: number;
  limit: PinAttemptLimit;
  attemptsLeft: number;
  waitMs: number;
};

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

function isInvalidatedBiometricError(error: unknown): boolean {
  const m = (error instanceof Error ? error.message : String(error)).toLowerCase();
  return m.includes("invalidat") || m.includes("biometry changed") || m.includes("new biometric");
}

export class KekManager implements IKekManager {
  private readonly clock: LockoutClock;
  private readonly keys: HardwareKeys;
  private readonly bioByteStore: BiometricByteStore | null;
  private readonly nativeVault: NativeKeyVaultBridge | null;
  /** D-03 / SEC-09 Phase 2: opaque native key-vault handle (while non-null, cachedKeyBytes/cachedPinKey stay null). */
  private nativeVaultHandle: string | null = null;
  private attemptLimitHandler: ((reason: SilentWipeReason) => Promise<unknown>) | null = null;
  private attemptWipe: Promise<void> | null = null;
  /**
   * SEC-09 Phase 2: the unwrapped DB key K while unlocked is held as a zeroizable Uint8Array and
   * passed to SQLCipher via `applyKeyBytesAsync` (`exsqlite3_key_v2`) without creating a JS hex
   * string. Biometric P copies are stored as raw bytes in `gdot-hardware-keys` when available.
   */
  private cachedKeyBytes: Uint8Array | null = null;
  /** P while unlocked (lets Settings add the fingerprint shortcut without asking for the PIN). */
  private cachedPinKey: Uint8Array | null = null;
  private inflight: Promise<void> | null = null;
  /** Bumped by every lock / cache clear: an unwrap that was started before it is discarded (SEC-15). */
  private lockGeneration = 0;

  constructor(deps: KekManagerDeps = {}) {
    const c = deps.clock;
    this.clock = c
      ? (): LockoutTime => {
          const v = (c as () => number | LockoutTime)();
          return typeof v === "number" ? { mono: v, bootId: "fixed" } : v;
        }
      : appLockoutClock;
    this.keys = deps.hardwareKeys ?? appHardwareKeys;
    this.bioByteStore =
      deps.biometricByteStore !== undefined ? deps.biometricByteStore : defaultBiometricByteStore();
    this.nativeVault =
      deps.nativeVault !== undefined ? deps.nativeVault : defaultNativeKeyVault();
  }

  private async readEnvelope(): Promise<LocalKeyEnvelope | null> {
    const raw = await SecureStore.getItemAsync(SECURE_STORE_LOCAL_KEY_ENVELOPE_KEY);
    return raw === null ? null : parseLocalKeyEnvelope(raw);
  }

  private async hasPinBlob(): Promise<boolean> {
    return (
      (await SecureStore.getItemAsync(SECURE_STORE_LOCAL_KEY_ENVELOPE_KEY)) !== null ||
      (await SecureStore.getItemAsync(SECURE_STORE_PIN_WRAPPED_KEK_KEY)) !== null
    );
  }

  /** Presence only — never decrypts the auth-bound biometric copy. */
  async hasKek(): Promise<boolean> {
    const mode = await this.getLockMode();
    if (mode === "none") return false;
    return this.hasPinBlob();
  }

  /**
   * Resolves the lock mode without decrypting the auth-bound copy.
   * Migrates legacy installs that only have a pin-wrapped blob or a present marker.
   */
  async getLockMode(): Promise<LockMode> {
    const mode = await SecureStore.getItemAsync(SECURE_STORE_KEK_MODE_KEY);
    if (mode === STORED_PIN) return "pin";
    // SEC-09: a fingerprint mode without a PIN envelope (legacy pre-round-5 install) fails closed.
    if (mode === STORED_PIN_BIOMETRIC || mode === STORED_LEGACY_BIOMETRIC) {
      return (await this.hasPinBlob()) ? "pin_biometric" : "none";
    }

    if (await this.hasPinBlob()) {
      await SecureStore.setItemAsync(SECURE_STORE_KEK_MODE_KEY, STORED_PIN);
      return "pin";
    }
    // A bare present marker (legacy fingerprint-only, no PIN) is never unlocked (SEC-09: fail closed).
    return "none";
  }

  async canUseBiometric(): Promise<boolean> {
    return (await getBiometricCapability()).canUseStrongForSecureStore;
  }

  async getLocalKeyProtection(): Promise<LocalKeyProtection | null> {
    const env = await this.readEnvelope().catch(() => null);
    if (!env) return null;
    const backend = localKeyBackend(env);
    return backend === "native" ? "hardware" : backend === "software" ? "software" : null;
  }

  /**
   * Round 10: has a hardware-bound envelope ever been written on this phone? Answered by a hardware
   * key (LOCAL_ERA_ALIAS) that SecureStore/file access cannot delete or restore from a backup, so
   * removing the envelope and putting an old PIN-only blob back does not reopen the old path.
   * (On a phone without secure hardware the marker lives in software storage: no stronger than H.)
   */
  private async envelopeEraStarted(): Promise<boolean> {
    return (await this.keys.securityLevel(LOCAL_ERA_ALIAS).catch(() => null)) !== null;
  }

  /** Best effort: a failure leaves the (already written) envelope in place and only the extra guard missing. */
  private async markEnvelopeEra(): Promise<void> {
    try {
      if (!(await this.envelopeEraStarted())) await this.keys.ensureWrapKey(LOCAL_ERA_ALIAS);
    } catch {
      /* the next successful unlock tries again */
    }
  }

  private async writeEnvelope(env: LocalKeyEnvelope): Promise<void> {
    await SecureStore.setItemAsync(SECURE_STORE_LOCAL_KEY_ENVELOPE_KEY, serializeLocalKeyEnvelope(env));
    // Marker after the envelope (never "marker without envelope" after a crash), before the old blob goes.
    await this.markEnvelopeEra();
    // The PIN-only blob (no hardware binding) is gone as soon as the envelope exists.
    await SecureStore.deleteItemAsync(SECURE_STORE_PIN_WRAPPED_KEK_KEY);
  }

  private async readDuress(): Promise<DuressRecord | null> {
    return parseDuressRecord(await SecureStore.getItemAsync(SECURE_STORE_DURESS_KEY).catch(() => null));
  }

  private async writeDuress(r: DuressRecord): Promise<void> {
    await SecureStore.setItemAsync(SECURE_STORE_DURESS_KEY, serializeDuressRecord(r));
  }

  /** A duress record always exists next to a PIN envelope (random when no duress PIN is set). */
  private async ensureDuressRecord(): Promise<DuressRecord> {
    const r = await this.readDuress();
    if (r) return r;
    const dummy = dummyDuressRecord();
    await this.writeDuress(dummy);
    return dummy;
  }

  private async resetLockout(): Promise<void> {
    await SecureStore.setItemAsync(SECURE_STORE_PIN_LOCKOUT_KEY, serializePinLockoutState(registerPinSuccess()));
  }

  /** SEC-09: zero the previous cached key, then keep a defensive copy (the caller zeroes its own). */
  private setCachedKey(bytes: Uint8Array): void {
    this.cachedKeyBytes?.fill(0);
    this.cachedKeyBytes = Uint8Array.from(bytes);
  }

  /** Caches K (and P) and returns a fresh wipeable copy of K (zero JS strings). */
  private setCacheBytes(k: Uint8Array, pinKey: Uint8Array | null): Uint8Array {
    if (this.nativeVaultHandle) {
      const old = this.nativeVaultHandle;
      this.nativeVaultHandle = null;
      this.nativeVault?.releaseVault(old);
    }
    this.setCachedKey(k);
    this.cachedPinKey?.fill(0);
    this.cachedPinKey = pinKey ? new Uint8Array(pinKey) : null;
    return Uint8Array.from(k);
  }

  private setVaultHandle(handle: string): string {
    if (this.nativeVaultHandle && this.nativeVaultHandle !== handle) {
      this.nativeVault?.releaseVault(this.nativeVaultHandle);
    }
    this.cachedKeyBytes?.fill(0);
    this.cachedKeyBytes = null;
    this.cachedPinKey?.fill(0);
    this.cachedPinKey = null;
    this.nativeVaultHandle = handle;
    return handle;
  }

  private async writeVaultBiometricCopy(vaultHandle: string): Promise<void> {
    if (!this.nativeVault) throw new AppAuthError("PIN_REQUIRED");
    await assertStrongBiometricForSecureStore();
    try {
      await this.nativeVault.saveVaultBiometricSecret(vaultHandle, BIO_SECRET_ALIAS, AUTH_PROMPT);
    } catch (error) {
      throw mapSecureStoreAuthError(error);
    }
    await SecureStore.deleteItemAsync(SECURE_STORE_KEK_KEY).catch(() => undefined);
    await SecureStore.setItemAsync(SECURE_STORE_KEK_PRESENT_KEY, "1");
    await SecureStore.setItemAsync(SECURE_STORE_KEK_BIO_FORMAT_KEY, BIO_FORMAT_BYTES);
  }

  private async renewVaultBiometricCopy(vaultHandle: string): Promise<boolean> {
    const mode = await SecureStore.getItemAsync(SECURE_STORE_KEK_MODE_KEY);
    if (mode !== STORED_PIN_BIOMETRIC && mode !== STORED_LEGACY_BIOMETRIC) return false;
    try {
      await this.writeVaultBiometricCopy(vaultHandle);
      await SecureStore.setItemAsync(SECURE_STORE_KEK_MODE_KEY, STORED_PIN_BIOMETRIC);
      return true;
    } catch {
      await this.fallBackToPinOnly();
      return false;
    }
  }

  /** Store P behind a Strong biometric (single prompt on write; raw bytes via gdot-hardware-keys when linked). */
  private async writeBiometricCopy(pinKey: Uint8Array): Promise<void> {
    await assertStrongBiometricForSecureStore();
    if (this.bioByteStore) {
      const copy = Uint8Array.from(pinKey);
      try {
        await this.bioByteStore.saveBiometricSecret(BIO_SECRET_ALIAS, copy, AUTH_PROMPT);
      } catch (error) {
        throw mapSecureStoreAuthError(error);
      } finally {
        copy.fill(0);
      }
      await SecureStore.deleteItemAsync(SECURE_STORE_KEK_KEY).catch(() => undefined);
      await SecureStore.setItemAsync(SECURE_STORE_KEK_PRESENT_KEY, "1");
      await SecureStore.setItemAsync(SECURE_STORE_KEK_BIO_FORMAT_KEY, BIO_FORMAT_BYTES);
      return;
    }
    try {
      await SecureStore.setItemAsync(SECURE_STORE_KEK_KEY, BIO_PREFIX + bytesToHex(pinKey), {
        requireAuthentication: true,
        authenticationPrompt: AUTH_PROMPT,
      });
    } catch (error) {
      throw mapSecureStoreAuthError(error);
    }
    await SecureStore.setItemAsync(SECURE_STORE_KEK_PRESENT_KEY, "1");
    await SecureStore.setItemAsync(SECURE_STORE_KEK_BIO_FORMAT_KEY, BIO_FORMAT_LEGACY);
  }

  private async dropBiometricCopy(): Promise<void> {
    await this.bioByteStore?.deleteBiometricSecret(BIO_SECRET_ALIAS).catch(() => undefined);
    await SecureStore.deleteItemAsync(SECURE_STORE_KEK_KEY);
    await SecureStore.deleteItemAsync(SECURE_STORE_KEK_PRESENT_KEY);
    await SecureStore.deleteItemAsync(SECURE_STORE_KEK_BIO_FORMAT_KEY);
  }

  /** Shortcut off, PIN only (fingerprint copy unusable or could not be renewed). */
  private async fallBackToPinOnly(): Promise<void> {
    await this.dropBiometricCopy();
    await SecureStore.setItemAsync(SECURE_STORE_KEK_MODE_KEY, STORED_PIN);
  }

  /** P changed (PIN change, KDF upgrade, legacy copy of K): renew the fingerprint copy if it is on. */
  private async renewBiometricCopy(pinKey: Uint8Array): Promise<boolean> {
    const mode = await SecureStore.getItemAsync(SECURE_STORE_KEK_MODE_KEY);
    if (mode !== STORED_PIN_BIOMETRIC && mode !== STORED_LEGACY_BIOMETRIC) return false;
    try {
      await this.writeBiometricCopy(pinKey);
      await SecureStore.setItemAsync(SECURE_STORE_KEK_MODE_KEY, STORED_PIN_BIOMETRIC);
      return true;
    } catch {
      await this.fallBackToPinOnly();
      return false;
    }
  }

  private async hasCurrentBiometricCopy(): Promise<boolean> {
    const fmt = await SecureStore.getItemAsync(SECURE_STORE_KEK_BIO_FORMAT_KEY);
    return fmt === BIO_FORMAT_BYTES || fmt === BIO_FORMAT_LEGACY;
  }

  async createKek(pin: PinInput, opts?: { biometric?: boolean }): Promise<{ biometricEnabled: boolean }> {
    validateAppPin(pin);
    if (this.nativeVault) {
      const pinBytes = pinToOwnedBytes(pin);
      let res: Awaited<ReturnType<NativeKeyVaultBridge["sealNewEnvelope"]>>;
      try {
        res = await this.nativeVault.sealNewEnvelope(pinBytes);
      } finally {
        pinBytes.fill(0);
      }
      if (res.status === "pin_invalid") throw new AppAuthError("PIN_INVALID", res.message);
      if (res.status === "device_key_gone") throw new AppAuthError("DEVICE_KEY_GONE", undefined, res.detail);
      if (res.status === "corrupt") throw new AppAuthError("UNKNOWN", res.message);
      if (res.status === "ok" && res.envelopeJson) {
        const parsedEnv = parseLocalKeyEnvelope(res.envelopeJson);
        await this.writeEnvelope(parsedEnv);
        await this.writeDuress(dummyDuressRecord());
        await this.resetLockout();
        await this.dropBiometricCopy();
        await SecureStore.setItemAsync(SECURE_STORE_KEK_MODE_KEY, STORED_PIN);
        this.setVaultHandle(res.vaultHandle);
        if (!opts?.biometric) return { biometricEnabled: false };
        try {
          await this.writeVaultBiometricCopy(res.vaultHandle);
          await SecureStore.setItemAsync(SECURE_STORE_KEK_MODE_KEY, STORED_PIN_BIOMETRIC);
          return { biometricEnabled: true };
        } catch {
          await this.dropBiometricCopy();
          return { biometricEnabled: false };
        }
      }
    }
    const k = getRandomBytes(32);
    const sealed = await sealLocalKey(this.keys, k, pin);
    try {
      await this.writeEnvelope(sealed.envelope);
      await this.writeDuress(dummyDuressRecord()); // a new PIN salt invalidates any old duress record
      await this.resetLockout();
      await this.dropBiometricCopy();
      await SecureStore.setItemAsync(SECURE_STORE_KEK_MODE_KEY, STORED_PIN);
      const tmp = this.setCacheBytes(k, sealed.pinKey);
      tmp.fill(0);
      if (!opts?.biometric) return { biometricEnabled: false };
      try {
        await this.writeBiometricCopy(sealed.pinKey);
        await SecureStore.setItemAsync(SECURE_STORE_KEK_MODE_KEY, STORED_PIN_BIOMETRIC);
        return { biometricEnabled: true };
      } catch {
        // The PIN-only lock stays; fingerprint can be turned on later in Settings.
        await this.dropBiometricCopy();
        return { biometricEnabled: false };
      }
    } finally {
      sealed.pinKey.fill(0);
      k.fill(0);
    }
  }

  private requireUnlocked(): void {
    if (!this.nativeVaultHandle && !this.cachedKeyBytes) {
      throw new AppAuthError("KEK_MISSING", "Unlock the app first.");
    }
  }

  /** A short-lived copy of the cached K; the caller zeroes it in finally. */
  private copyCachedKey(): Uint8Array {
    if (!this.cachedKeyBytes) throw new AppAuthError("KEK_MISSING", "Unlock the app first.");
    return Uint8Array.from(this.cachedKeyBytes);
  }

  async changePin(oldPin: PinInput, newPin: PinInput): Promise<{ biometricEnabled: boolean }> {
    validateAppPin(newPin);
    // Verifies the old PIN with the lockout (and upgrades an old blob to an envelope first).
    // A wrong old PIN leaves the unlocked session as it is.
    const verified = await this.unwrapWithPinCredential(oldPin);
    if (verified.kind === "vault" && this.nativeVault) {
      const envRaw = await SecureStore.getItemAsync(SECURE_STORE_LOCAL_KEY_ENVELOPE_KEY);
      if (!envRaw) throw new AppAuthError("KEK_MISSING");
      const duressRaw = await SecureStore.getItemAsync(SECURE_STORE_DURESS_KEY);
      const newPinBytes = pinToOwnedBytes(newPin);
      let rw: Awaited<ReturnType<NativeKeyVaultBridge["rewrapEnvelope"]>>;
      try {
        rw = await this.nativeVault.rewrapEnvelope(verified.handle, newPinBytes, envRaw, true, duressRaw);
      } finally {
        newPinBytes.fill(0);
      }
      if (rw.status === "pin_invalid") throw new AppAuthError("PIN_INVALID", rw.message);
      if (rw.status === "device_key_gone") throw new AppAuthError("DEVICE_KEY_GONE", undefined, rw.detail);
      if (rw.status !== "ok" || !rw.envelopeJson) {
        throw new AppAuthError("UNKNOWN", "Failed to rewrap local key envelope");
      }
      if (rw.duressMatched) await this.writeDuress(dummyDuressRecord());
      await this.writeEnvelope(parseLocalKeyEnvelope(rw.envelopeJson));
      await this.resetLockout();
      this.setVaultHandle(verified.handle);
      const mode = await SecureStore.getItemAsync(SECURE_STORE_KEK_MODE_KEY);
      if (mode !== STORED_PIN_BIOMETRIC) return { biometricEnabled: false };
      return { biometricEnabled: await this.renewVaultBiometricCopy(verified.handle) };
    }
    if (verified.kind === "bytes") verified.bytes.fill(0);
    const k = this.copyCachedKey();
    let sealed: Awaited<ReturnType<typeof rewrapLocalKey>>;
    try {
      const env = await this.readEnvelope();
      if (!env) throw new AppAuthError("KEK_MISSING");
      // Same pin salt and KDF settings: a duress PIN stays valid after the PIN change.
      sealed = await rewrapLocalKey(this.keys, env, k, newPin, { keepPinKdf: true });
    } catch (e) {
      k.fill(0);
      throw e;
    }
    try {
      const duress = await this.ensureDuressRecord();
      // The new app PIN equals the duress PIN: that duress PIN can no longer work — drop it
      // silently (never tell anyone whether one was set).
      if (await pinKeyMatchesDuress(this.keys, sealed.envelope, sealed.pinKey, duress)) await this.writeDuress(dummyDuressRecord());
      await this.writeEnvelope(sealed.envelope);
      await this.resetLockout();
      this.setCacheBytes(k, sealed.pinKey).fill(0);
      const mode = await SecureStore.getItemAsync(SECURE_STORE_KEK_MODE_KEY);
      if (mode !== STORED_PIN_BIOMETRIC) return { biometricEnabled: false };
      return { biometricEnabled: await this.renewBiometricCopy(sealed.pinKey) };
    } finally {
      sealed.pinKey.fill(0);
      k.fill(0);
    }
  }

  async enableBiometric(): Promise<void> {
    this.requireUnlocked();
    if (!(await this.hasPinBlob())) throw new AppAuthError("PIN_REQUIRED");
    if (!(await this.readEnvelope())) throw new AppAuthError("PIN_REQUIRED");
    if (this.nativeVaultHandle && this.nativeVault) {
      await this.writeVaultBiometricCopy(this.nativeVaultHandle);
      await SecureStore.setItemAsync(SECURE_STORE_KEK_MODE_KEY, STORED_PIN_BIOMETRIC);
      return;
    }
    if (!this.cachedPinKey) throw new AppAuthError("PIN_REQUIRED");
    await this.writeBiometricCopy(this.cachedPinKey);
    await SecureStore.setItemAsync(SECURE_STORE_KEK_MODE_KEY, STORED_PIN_BIOMETRIC);
  }

  async disableBiometric(): Promise<void> {
    if (!(await this.hasPinBlob())) throw new AppAuthError("PIN_REQUIRED");
    await this.fallBackToPinOnly();
  }

  clearCachedPassphrase(): void {
    this.lockGeneration++;
    if (this.nativeVaultHandle) {
      const handle = this.nativeVaultHandle;
      this.nativeVaultHandle = null;
      this.nativeVault?.releaseVault(handle);
    }
    // SEC-09: zero the key bytes in place before dropping the reference.
    this.cachedKeyBytes?.fill(0);
    this.cachedKeyBytes = null;
    this.cachedPinKey?.fill(0);
    this.cachedPinKey = null;
  }

  hasCachedPassphrase(): boolean {
    return this.nativeVaultHandle !== null || this.cachedKeyBytes !== null;
  }

  async getDbUnlockCredential(opts?: { pin?: PinInput }): Promise<DbUnlockCredential> {
    if (this.nativeVaultHandle) return { kind: "vault", handle: this.nativeVaultHandle };
    if (this.cachedKeyBytes) return { kind: "bytes", bytes: Uint8Array.from(this.cachedKeyBytes) };

    const generation = this.lockGeneration;
    if (!this.inflight) {
      const run = this.loadCredential(opts).then((cred) => {
        try {
          if (generation !== this.lockGeneration) {
            if (cred.kind === "vault") this.nativeVault?.releaseVault(cred.handle);
            this.clearCachedPassphrase();
            throw new AppAuthError("USER_CANCEL");
          }
        } finally {
          if (cred.kind === "bytes") cred.bytes.fill(0);
        }
      });
      this.inflight = run.finally(() => {
        this.inflight = null;
      });
    }
    await this.inflight;
    if (generation !== this.lockGeneration) {
      throw new AppAuthError("USER_CANCEL");
    }
    if (this.nativeVaultHandle) return { kind: "vault", handle: this.nativeVaultHandle };
    if (this.cachedKeyBytes) return { kind: "bytes", bytes: Uint8Array.from(this.cachedKeyBytes) };
    throw new AppAuthError("USER_CANCEL");
  }

  async getKeyBytesForDb(opts?: { pin?: PinInput }): Promise<Uint8Array> {
    const cred = await this.getDbUnlockCredential(opts);
    if (cred.kind === "vault") {
      throw new AppAuthError("UNKNOWN", "Native vault is active; raw DB key bytes are never exported to JS");
    }
    return cred.bytes;
  }

  async getPassphraseForDb(opts?: { pin?: PinInput }): Promise<string> {
    const keyBytes = await this.getKeyBytesForDb(opts);
    try {
      return bytesToHex(keyBytes);
    } finally {
      keyBytes.fill(0);
    }
  }

  private async loadCredential(opts?: { pin?: PinInput }): Promise<DbUnlockCredential> {
    const mode = await this.getLockMode();

    if (mode === "none") {
      throw new AppAuthError("KEK_MISSING");
    }

    if (opts?.pin !== undefined) return this.unwrapWithPinCredential(opts.pin);
    if (mode === "pin") throw new AppAuthError("PIN_REQUIRED");
    // An old fingerprint copy holds K itself: never read it again; one PIN unlock upgrades it.
    if (!(await this.hasCurrentBiometricCopy())) throw new AppAuthError("PIN_UPGRADE_REQUIRED");
    return this.unwrapWithBiometricCredential();
  }

  private async unwrapWithPinCredential(pin: PinInput): Promise<DbUnlockCredential> {
    if (this.nativeVault) {
      const vaultHandle = await this.tryUnwrapWithPinViaVault(pin);
      if (vaultHandle !== null) return { kind: "vault", handle: vaultHandle };
    }
    return { kind: "bytes", bytes: await this.unwrapWithPinBytes(pin) };
  }

  private async tryUnwrapWithPinViaVault(pin: PinInput): Promise<string | null> {
    const vault = this.nativeVault!;
    const now = this.clock();
    const lockRaw = await SecureStore.getItemAsync(SECURE_STORE_PIN_LOCKOUT_KEY);
    const lockState = normalizePinLockoutState(parsePinLockoutState(lockRaw), now);
    if (lockState.failedCount > 0) {
      await SecureStore.setItemAsync(SECURE_STORE_PIN_LOCKOUT_KEY, serializePinLockoutState(lockState));
    }
    assertPinUnlockAllowed(lockState, now);
    const limit = await this.getPinAttemptLimit();

    const envRaw = await SecureStore.getItemAsync(SECURE_STORE_LOCAL_KEY_ENVELOPE_KEY);
    if (!envRaw) {
      const legacyRaw = await SecureStore.getItemAsync(SECURE_STORE_PIN_WRAPPED_KEK_KEY);
      if (!legacyRaw) throw new AppAuthError("KEK_MISSING");
      throw new AppAuthError(
        "DEVICE_KEY_GONE",
        undefined,
        (await this.envelopeEraStarted()) ? "ENVELOPE_ERA" : "LEGACY_PIN_BLOB",
      );
    }

    const failed = registerPinFailure(lockState, now);
    await SecureStore.setItemAsync(SECURE_STORE_PIN_LOCKOUT_KEY, serializePinLockoutState(failed));
    const duressRaw = await SecureStore.getItemAsync(SECURE_STORE_DURESS_KEY);
    const pinBytes = pinToOwnedBytes(pin);
    try {
      const res = await vault.unlockWithPin(pinBytes, envRaw, duressRaw);
      if (res.status === "unsupported_backend") {
        await SecureStore.setItemAsync(SECURE_STORE_PIN_LOCKOUT_KEY, serializePinLockoutState(lockState));
        return null;
      }
      if (res.status === "duress") {
        await SecureStore.setItemAsync(SECURE_STORE_PIN_LOCKOUT_KEY, serializePinLockoutState(lockState));
        await this.silentWipe("duress");
        throw new AppAuthError("SILENT_WIPE");
      }
      if (res.status === "wrong_pin") {
        if (attemptsLeft(failed, limit) === 0) {
          await this.silentWipe("attempt-limit");
          throw new AppAuthError("ATTEMPTS_EXHAUSTED");
        }
        assertPinUnlockAllowed(failed, now);
        throw new AppAuthError("AUTH_FAILED");
      }
      if (res.status === "device_key_gone") {
        await SecureStore.setItemAsync(SECURE_STORE_PIN_LOCKOUT_KEY, serializePinLockoutState(lockState));
        throw new AppAuthError("DEVICE_KEY_GONE", undefined, res.detail);
      }
      if (res.status === "pin_invalid") {
        await SecureStore.setItemAsync(SECURE_STORE_PIN_LOCKOUT_KEY, serializePinLockoutState(lockState));
        throw new AppAuthError("PIN_INVALID", res.message);
      }
      if (res.status !== "ok") {
        await SecureStore.setItemAsync(SECURE_STORE_PIN_LOCKOUT_KEY, serializePinLockoutState(lockState));
        throw new AppAuthError("UNKNOWN", res.status === "corrupt" ? res.message : "Corrupt local key envelope");
      }

      await this.resetLockout();
      try {
        if (res.needsKdfUpgrade) {
          const rw = await vault.rewrapEnvelope(res.vaultHandle, pinBytes, envRaw, false, null);
          if (rw.status === "ok" && rw.envelopeJson) {
            await this.writeEnvelope(parseLocalKeyEnvelope(rw.envelopeJson));
            await this.renewVaultBiometricCopy(res.vaultHandle);
          }
        } else if (!(await this.hasCurrentBiometricCopy())) {
          await this.renewVaultBiometricCopy(res.vaultHandle);
        }
      } catch {
        /* keep current envelope */
      }
      await this.markEnvelopeEra();
      await this.ensureDuressRecord().catch(() => undefined);
      return this.setVaultHandle(res.vaultHandle);
    } finally {
      pinBytes.fill(0);
    }
  }

  private async unwrapWithBiometricCredential(): Promise<DbUnlockCredential> {
    if (this.nativeVault) {
      const vaultHandle = await this.tryUnwrapWithBiometricViaVault();
      if (vaultHandle !== null) return { kind: "vault", handle: vaultHandle };
    }
    return { kind: "bytes", bytes: await this.unwrapWithBiometricBytes() };
  }

  private async tryUnwrapWithBiometricViaVault(): Promise<string | null> {
    const vault = this.nativeVault!;
    await assertStrongBiometricForSecureStore();
    const envRaw = await SecureStore.getItemAsync(SECURE_STORE_LOCAL_KEY_ENVELOPE_KEY);
    if (!envRaw) throw new AppAuthError("KEK_MISSING");
    const parsedEnv = parseLocalKeyEnvelope(envRaw);
    if (localKeyBackend(parsedEnv) !== "native") return null;

    const fmt = await SecureStore.getItemAsync(SECURE_STORE_KEK_BIO_FORMAT_KEY);
    const hasNativeBio =
      fmt === BIO_FORMAT_BYTES ||
      (this.bioByteStore !== null && (await this.bioByteStore.hasBiometricSecret(BIO_SECRET_ALIAS).catch(() => false)));

    if (hasNativeBio) {
      let res: Awaited<ReturnType<NativeKeyVaultBridge["unlockWithBiometric"]>>;
      try {
        res = await vault.unlockWithBiometric(BIO_SECRET_ALIAS, AUTH_PROMPT, envRaw);
      } catch (error) {
        if (isInvalidatedBiometricError(error)) {
          await this.fallBackToPinOnly();
          throw new AppAuthError("BIOMETRIC_RESET");
        }
        throw mapSecureStoreAuthError(error);
      }
      if (res.status === "unsupported_backend") return null;
      if (res.status === "biometric_missing" || res.status === "wrong_pin") {
        await this.fallBackToPinOnly();
        throw new AppAuthError("BIOMETRIC_RESET");
      }
      if (res.status === "device_key_gone") throw new AppAuthError("DEVICE_KEY_GONE", undefined, res.detail);
      if (res.status !== "ok") throw new AppAuthError("UNKNOWN", "Corrupt local key envelope");
      return this.setVaultHandle(res.vaultHandle);
    }

    let stored: string | null;
    try {
      stored = await SecureStore.getItemAsync(SECURE_STORE_KEK_KEY, {
        requireAuthentication: true,
        authenticationPrompt: AUTH_PROMPT,
      });
    } catch (error) {
      if (isInvalidatedBiometricError(error)) {
        await this.fallBackToPinOnly();
        throw new AppAuthError("BIOMETRIC_RESET");
      }
      throw mapSecureStoreAuthError(error);
    }
    if (!stored || !stored.startsWith(BIO_PREFIX) || !/^[0-9a-f]{64,}$/i.test(stored.slice(BIO_PREFIX.length))) {
      await this.fallBackToPinOnly();
      throw new AppAuthError("BIOMETRIC_RESET");
    }
    const pinKey = hexToBytes(stored.slice(BIO_PREFIX.length));
    try {
      const res = await vault.unlockWithLegacyPinKey(pinKey, envRaw);
      if (res.status === "unsupported_backend") return null;
      if (res.status === "wrong_pin") {
        await this.fallBackToPinOnly();
        throw new AppAuthError("BIOMETRIC_RESET");
      }
      if (res.status === "device_key_gone") throw new AppAuthError("DEVICE_KEY_GONE", undefined, res.detail);
      if (res.status !== "ok") throw new AppAuthError("UNKNOWN", "Corrupt local key envelope");
      const handle = this.setVaultHandle(res.vaultHandle);
      await this.writeVaultBiometricCopy(handle).catch(() => undefined);
      return handle;
    } finally {
      pinKey.fill(0);
    }
  }

  private async unwrapWithPinBytes(pin: PinInput): Promise<Uint8Array> {
    const now = this.clock();
    const lockRaw = await SecureStore.getItemAsync(SECURE_STORE_PIN_LOCKOUT_KEY);
    // Re-anchored at this boot's monotonic time (a reboot restarts the remaining delay).
    const lockState = normalizePinLockoutState(parsePinLockoutState(lockRaw), now);
    if (lockState.failedCount > 0) {
      await SecureStore.setItemAsync(SECURE_STORE_PIN_LOCKOUT_KEY, serializePinLockoutState(lockState));
    }
    assertPinUnlockAllowed(lockState, now);
    const limit = await this.getPinAttemptLimit();

    const env = await this.readEnvelope();
    if (!env) {
      const legacyRaw = await SecureStore.getItemAsync(SECURE_STORE_PIN_WRAPPED_KEK_KEY);
      if (!legacyRaw) throw new AppAuthError("KEK_MISSING");
      // P2-20: legacy PIN-only blob fallback removed. Refuse unconditionally before anything is
      // counted (not a wrong PIN) and without writing anything, whether or not the round-10
      // envelope-era marker is present.
      throw new AppAuthError(
        "DEVICE_KEY_GONE",
        undefined,
        (await this.envelopeEraStarted()) ? "ENVELOPE_ERA" : "LEGACY_PIN_BLOB",
      );
    }
    // Phase 2 round 0: count the attempt as failed BEFORE the slow KDF, so killing the app while
    // it runs cannot skip the failure and its delay. Success resets it below.
    const failed = registerPinFailure(lockState, now);
    await SecureStore.setItemAsync(SECURE_STORE_PIN_LOCKOUT_KEY, serializePinLockoutState(failed));
    let key: Uint8Array;
    let pinKey: Uint8Array;
    try {
      // One KDF pass, checked against the real envelope AND the duress record.
      const check = await checkLocalKeyPin(this.keys, env, pin, await this.readDuress());
      if (check.kind === "duress") {
        // Not a failed attempt: put the counter back, then the same silent wipe as at the limit.
        await SecureStore.setItemAsync(SECURE_STORE_PIN_LOCKOUT_KEY, serializePinLockoutState(lockState));
        await this.silentWipe("duress");
        throw new AppAuthError("SILENT_WIPE");
      }
      ({ key, pinKey } = check);
      await this.resetLockout();
    } catch (e) {
      // Duress: everything (the counter too) is already gone; write nothing back.
      if (e instanceof AppAuthError && e.code === "SILENT_WIPE") throw e;
      if (e instanceof AppAuthError && e.code === "AUTH_FAILED") {
        if (attemptsLeft(failed, limit) === 0) {
          await this.silentWipe("attempt-limit");
          throw new AppAuthError("ATTEMPTS_EXHAUSTED");
        }
        assertPinUnlockAllowed(failed, now);
      } else {
        // Not a wrong PIN (native KDF unavailable, this phone's secure key gone…): does not count.
        await SecureStore.setItemAsync(SECURE_STORE_PIN_LOCKOUT_KEY, serializePinLockoutState(lockState));
      }
      throw e;
    }

    try {
      // Upgrades after a verified PIN. Best effort: a failure keeps the current blob (retried on
      // the next unlock) and never blocks the unlock itself.
      try {
        if (localKeyNeedsKdfUpgrade(env)) {
          const sealed = await rewrapLocalKey(this.keys, env, key, pin);
          await this.writeEnvelope(sealed.envelope);
          pinKey.fill(0);
          pinKey = sealed.pinKey;
          await this.renewBiometricCopy(pinKey);
        } else if (!(await this.hasCurrentBiometricCopy())) {
          // Envelope already there but the fingerprint copy is still an old copy of K.
          await this.renewBiometricCopy(pinKey);
        }
      } catch {
        /* keep the current envelope */
      }
      await this.markEnvelopeEra(); // envelopes written before round 10 get the marker now
      await this.ensureDuressRecord().catch(() => undefined); // installs from before round 4
      return this.setCacheBytes(key, pinKey);
    } finally {
      key.fill(0);
      pinKey.fill(0);
    }
  }

  async confirmPin(pin: PinInput): Promise<void> {
    if ((await this.getLockMode()) === "none") throw new AppAuthError("PIN_REQUIRED");
    const verified = await this.unwrapWithPinCredential(pin);
    if (verified.kind === "bytes") verified.bytes.fill(0);
  }

  async setDuressPin(realPin: PinInput, duressPin: PinInput): Promise<void> {
    validateAppPin(duressPin);
    if (pinInputsEqual(duressPin, realPin)) throw new AppAuthError("DURESS_PIN_INVALID");
    // Verifies the real PIN (lockout, limit, duress → wipe) and upgrades old blobs first.
    const verified = await this.unwrapWithPinCredential(realPin);
    if (verified.kind === "bytes") verified.bytes.fill(0);
    const envRaw = await SecureStore.getItemAsync(SECURE_STORE_LOCAL_KEY_ENVELOPE_KEY);
    if (!envRaw) throw new AppAuthError("KEK_MISSING");
    const env = parseLocalKeyEnvelope(envRaw);
    // A pending KDF upgrade would change the pin salt and silently void the duress PIN.
    if (!localKeyUsesArgon2(env)) throw new AppAuthError("NATIVE_ARGON2_UNAVAILABLE");
    if (verified.kind === "vault" && this.nativeVault) {
      const duressBytes = pinToOwnedBytes(duressPin);
      let res: Awaited<ReturnType<NativeKeyVaultBridge["sealDuressRecord"]>>;
      try {
        res = await this.nativeVault.sealDuressRecord(verified.handle, duressBytes, envRaw);
      } finally {
        duressBytes.fill(0);
      }
      if (res.status === "duress_pin_invalid") throw new AppAuthError("DURESS_PIN_INVALID");
      if (res.status === "device_key_gone") throw new AppAuthError("DEVICE_KEY_GONE", undefined, res.detail);
      if (res.status !== "ok" || !res.envelopeJson) throw new AppAuthError("UNKNOWN", "Failed to seal duress record");
      const parsed = parseDuressRecord(res.envelopeJson);
      if (!parsed) throw new AppAuthError("UNKNOWN", "Failed to seal duress record");
      await this.writeDuress(parsed);
      return;
    }
    await this.writeDuress(await sealDuressRecord(this.keys, env, duressPin));
  }

  async removeDuressPin(realPin: PinInput): Promise<void> {
    const verified = await this.unwrapWithPinCredential(realPin);
    if (verified.kind === "bytes") verified.bytes.fill(0);
    await this.writeDuress(dummyDuressRecord());
  }

  /** Fingerprint shortcut: P from the Strong-biometric copy, then H from this phone's hardware. */
  private async unwrapWithBiometricBytes(): Promise<Uint8Array> {
    await assertStrongBiometricForSecureStore();

    const fmt = await SecureStore.getItemAsync(SECURE_STORE_KEK_BIO_FORMAT_KEY);
    const useNativeByteStore =
      this.bioByteStore !== null &&
      (fmt === BIO_FORMAT_BYTES || (await this.bioByteStore.hasBiometricSecret(BIO_SECRET_ALIAS).catch(() => false)));

    let pinKey: Uint8Array;
    let migratedFromLegacy = false;

    if (useNativeByteStore && this.bioByteStore) {
      let raw: Uint8Array | null;
      try {
        raw = await this.bioByteStore.readBiometricSecret(BIO_SECRET_ALIAS, AUTH_PROMPT);
      } catch (error) {
        if (isInvalidatedBiometricError(error)) {
          await this.fallBackToPinOnly();
          throw new AppAuthError("BIOMETRIC_RESET");
        }
        throw mapSecureStoreAuthError(error);
      }
      if (!raw || raw.length < 32) {
        raw?.fill(0);
        await this.fallBackToPinOnly();
        throw new AppAuthError("BIOMETRIC_RESET");
      }
      pinKey = raw;
    } else {
      // Legacy SecureStore "p1:" hex path (or environments without native biometric byte store).
      let stored: string | null;
      try {
        stored = await SecureStore.getItemAsync(SECURE_STORE_KEK_KEY, {
          requireAuthentication: true,
          authenticationPrompt: AUTH_PROMPT,
        });
      } catch (error) {
        if (isInvalidatedBiometricError(error)) {
          // The OS dropped the biometric key (fingerprints changed): PIN only from now on.
          await this.fallBackToPinOnly();
          throw new AppAuthError("BIOMETRIC_RESET");
        }
        throw mapSecureStoreAuthError(error);
      }
      if (!stored || !stored.startsWith(BIO_PREFIX) || !/^[0-9a-f]{64,}$/i.test(stored.slice(BIO_PREFIX.length))) {
        await this.fallBackToPinOnly();
        throw new AppAuthError("BIOMETRIC_RESET");
      }
      pinKey = hexToBytes(stored.slice(BIO_PREFIX.length));
      migratedFromLegacy = this.bioByteStore !== null;
    }

    const env = await this.readEnvelope();
    if (!env) {
      pinKey.fill(0);
      throw new AppAuthError("KEK_MISSING");
    }
    try {
      const key = await openLocalKeyWithPinKey(this.keys, env, pinKey);
      try {
        const out = this.setCacheBytes(key, pinKey);
        if (migratedFromLegacy && this.bioByteStore) {
          // One-time seamless migration from legacy SecureStore hex to raw-byte hardware storage.
          // Best-effort: if the user cancels the write prompt, keep them unlocked and retry next time.
          await this.writeBiometricCopy(pinKey).catch(() => undefined);
        }
        return out;
      } finally {
        key.fill(0);
      }
    } catch (e) {
      if (e instanceof AppAuthError && e.code === "AUTH_FAILED") {
        // Stale copy (P from an older PIN): drop it; the PIN still works.
        await this.fallBackToPinOnly();
        throw new AppAuthError("BIOMETRIC_RESET");
      }
      throw e;
    } finally {
      pinKey.fill(0);
    }
  }

  async getPinAttemptLimit(): Promise<PinAttemptLimit> {
    return parsePinAttemptLimit(await SecureStore.getItemAsync(SECURE_STORE_PIN_ATTEMPT_LIMIT_KEY));
  }

  async setPinAttemptLimit(limit: PinAttemptLimit): Promise<void> {
    if (!(PIN_ATTEMPT_LIMITS as readonly number[]).includes(limit)) throw new AppAuthError("UNKNOWN", "Unsupported attempt limit");
    this.requireUnlocked();
    await SecureStore.setItemAsync(SECURE_STORE_PIN_ATTEMPT_LIMIT_KEY, String(limit));
  }

  async getPinAttemptStatus(): Promise<PinAttemptStatus> {
    const state = parsePinLockoutState(await SecureStore.getItemAsync(SECURE_STORE_PIN_LOCKOUT_KEY));
    const limit = await this.getPinAttemptLimit();
    return {
      failedCount: state.failedCount,
      limit,
      attemptsLeft: attemptsLeft(state, limit),
      waitMs: remainingLockoutMs(state, this.clock()),
    };
  }

  setAttemptLimitHandler(handler: ((reason: SilentWipeReason) => Promise<unknown>) | null): void {
    this.attemptLimitHandler = handler;
  }

  /**
   * The Nth wrong PIN, or the duress PIN (round 4: same path, so both look the same afterwards).
   * First (fast, offline, before anything else can be interrupted) the local
   * DB key is destroyed — envelope, fingerprint copy, the hardware key holding H — so the data is
   * unreadable even if the app is killed right now. Then the wired handler runs the full wipe
   * (self-removal + destructive sign-out) exactly once.
   */
  private silentWipe(reason: SilentWipeReason): Promise<void> {
    if (!this.attemptWipe) {
      this.attemptWipe = (async () => {
        await this.wipeKek();
        const handler = this.attemptLimitHandler;
        if (handler) {
          try {
            await handler(reason);
          } catch {
            /* the key is already gone; the rest is best effort */
          }
        }
      })().finally(() => {
        this.attemptWipe = null;
      });
    }
    return this.attemptWipe;
  }

  async wipeKek(): Promise<void> {
    this.clearCachedPassphrase();
    this.nativeVault?.clearAllVaults();
    this.inflight = null;
    await this.bioByteStore?.deleteBiometricSecret(BIO_SECRET_ALIAS).catch(() => undefined);
    await SecureStore.deleteItemAsync(SECURE_STORE_KEK_KEY);
    await SecureStore.deleteItemAsync(SECURE_STORE_LOCAL_KEY_ENVELOPE_KEY);
    await SecureStore.deleteItemAsync(SECURE_STORE_PIN_WRAPPED_KEK_KEY);
    await SecureStore.deleteItemAsync(SECURE_STORE_KEK_MODE_KEY);
    await SecureStore.deleteItemAsync(SECURE_STORE_KEK_PRESENT_KEY);
    await SecureStore.deleteItemAsync(SECURE_STORE_KEK_BIO_FORMAT_KEY);
    await SecureStore.deleteItemAsync(SECURE_STORE_PIN_LOCKOUT_KEY);
    await SecureStore.deleteItemAsync(SECURE_STORE_PIN_ATTEMPT_LIMIT_KEY);
    await SecureStore.deleteItemAsync(SECURE_STORE_DURESS_KEY);
    await SecureStore.deleteItemAsync(SECURE_STORE_LOCK_PREFS_KEY);
    // The hardware key holding H (destructive sign-out also deletes every app key).
    await this.keys.deleteKey(LOCAL_KEY_WRAP_ALIAS).catch(() => undefined);
  }
}

export const kekManager = new KekManager();
