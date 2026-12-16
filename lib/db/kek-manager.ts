import * as SecureStore from "expo-secure-store";
import { getRandomBytes } from "expo-crypto";

import { AppAuthError } from "@/lib/auth/app-auth-error";
import {
  assertStrongBiometricForSecureStore,
  getBiometricCapability,
  mapSecureStoreAuthError,
} from "@/lib/auth/biometric-capability";
import { parsePinWrappedKek, unwrapKekWithPin, validateAppPin } from "@/lib/crypto/pin-kek";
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
 *  - "biometric_only": legacy install from before round 5 (fingerprint only, no PIN). It must
 *                      set a PIN right after its next biometric unlock (setRequiredPin), with
 *                      the same K, so no data is lost.
 *
 * Old blobs (D3 option B, upgrade in place, no PRAGMA rekey): a PIN-only blob
 * (SECURE_STORE_PIN_WRAPPED_KEK_KEY, scrypt/Argon2id) is opened once more on the next PIN unlock
 * and replaced by an envelope around the SAME K. An old fingerprint copy that holds K itself is
 * never read again in "pin_biometric" mode (PIN_UPGRADE_REQUIRED); that PIN unlock replaces it
 * with a P copy (one fingerprint prompt) or turns the shortcut off if that fails.
 */
export type LockMode = "none" | "pin" | "pin_biometric" | "biometric_only";

/** Stored values of SECURE_STORE_KEK_MODE_KEY ("biometric" = legacy fingerprint-only). */
const STORED_PIN = "pin";
const STORED_PIN_BIOMETRIC = "pin_biometric";
const STORED_LEGACY_BIOMETRIC = "biometric";
/** Fingerprint copy format: "p1:" + hex(P). Anything else in that slot is a legacy copy of K. */
const BIO_FORMAT = "p1";
const BIO_PREFIX = "p1:";

export type LocalKeyProtection = "hardware" | "software";

export interface IKekManager {
  hasKek(): Promise<boolean>;
  getLockMode(): Promise<LockMode>;
  /**
   * New DB key, sealed by this phone's hardware key + `pin`. With `biometric: true` and a usable
   * Strong biometric the fingerprint shortcut is added as well (one prompt); if that fails the
   * PIN-only lock stays.
   */
  createKek(pin: string, opts?: { biometric?: boolean }): Promise<{ biometricEnabled: boolean }>;
  /** Unwrap with the PIN when given; without it, use the fingerprint shortcut if enabled. */
  getPassphraseForDb(opts?: { pin?: string }): Promise<string>;
  /** Legacy fingerprint-only install: add the required PIN. The key must be unlocked (cached). */
  setRequiredPin(pin: string): Promise<void>;
  /**
   * Change the app PIN: checks `oldPin` (counts toward the PIN lockout), then re-wraps only the
   * DB key (same K, same hardware secret). The fingerprint copy is renewed (one prompt) or
   * turned off when that fails.
   */
  changePin(oldPin: string, newPin: string): Promise<{ biometricEnabled: boolean }>;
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
  setDuressPin(realPin: string, duressPin: string): Promise<void>;
  /** Replace the duress record with a random one (needs the real app PIN). */
  removeDuressPin(realPin: string): Promise<void>;
  /**
   * Phase 3 round 1b: re-check the app PIN before a sensitive action (sending the chat history to
   * another device). Same rules as an unlock — counts toward the lockout and the attempt limit, and
   * the duress PIN wipes silently — but nothing else changes. Throws on a wrong PIN.
   */
  confirmPin(pin: string): Promise<void>;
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
};

function isInvalidatedBiometricError(error: unknown): boolean {
  const m = (error instanceof Error ? error.message : String(error)).toLowerCase();
  return m.includes("invalidat") || m.includes("biometry changed") || m.includes("new biometric");
}

export class KekManager implements IKekManager {
  private readonly clock: LockoutClock;
  private readonly keys: HardwareKeys;
  private attemptLimitHandler: ((reason: SilentWipeReason) => Promise<unknown>) | null = null;
  private attemptWipe: Promise<void> | null = null;
  private cachedPassphrase: string | null = null;
  /** P while unlocked (lets Settings add the fingerprint shortcut without asking for the PIN). */
  private cachedPinKey: Uint8Array | null = null;
  private inflight: Promise<string> | null = null;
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
    if (mode === "biometric_only") return true;
    return this.hasPinBlob();
  }

  /**
   * Resolves the lock mode without decrypting the auth-bound copy.
   * Migrates legacy installs that only have a pin-wrapped blob or a present marker.
   */
  async getLockMode(): Promise<LockMode> {
    const mode = await SecureStore.getItemAsync(SECURE_STORE_KEK_MODE_KEY);
    if (mode === STORED_PIN) return "pin";
    if (mode === STORED_PIN_BIOMETRIC) return (await this.hasPinBlob()) ? "pin_biometric" : "biometric_only";
    if (mode === STORED_LEGACY_BIOMETRIC) return (await this.hasPinBlob()) ? "pin_biometric" : "biometric_only";

    if (await this.hasPinBlob()) {
      await SecureStore.setItemAsync(SECURE_STORE_KEK_MODE_KEY, STORED_PIN);
      return "pin";
    }
    // Legacy biometric: non-auth present marker only (never probe the auth-bound copy).
    if ((await SecureStore.getItemAsync(SECURE_STORE_KEK_PRESENT_KEY)) === "1") {
      await SecureStore.setItemAsync(SECURE_STORE_KEK_MODE_KEY, STORED_LEGACY_BIOMETRIC);
      return "biometric_only";
    }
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

  private setCache(k: Uint8Array | string, pinKey: Uint8Array | null): string {
    const hex = typeof k === "string" ? k : bytesToHex(k);
    this.cachedPassphrase = hex;
    this.cachedPinKey?.fill(0);
    this.cachedPinKey = pinKey ? new Uint8Array(pinKey) : null;
    return hex;
  }

  /** Store P behind a Strong biometric (single prompt on write). */
  private async writeBiometricCopy(pinKey: Uint8Array): Promise<void> {
    await assertStrongBiometricForSecureStore();
    try {
      await SecureStore.setItemAsync(SECURE_STORE_KEK_KEY, BIO_PREFIX + bytesToHex(pinKey), {
        requireAuthentication: true,
        authenticationPrompt: AUTH_PROMPT,
      });
    } catch (error) {
      throw mapSecureStoreAuthError(error);
    }
    await SecureStore.setItemAsync(SECURE_STORE_KEK_PRESENT_KEY, "1");
    await SecureStore.setItemAsync(SECURE_STORE_KEK_BIO_FORMAT_KEY, BIO_FORMAT);
  }

  private async dropBiometricCopy(): Promise<void> {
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
    return (await SecureStore.getItemAsync(SECURE_STORE_KEK_BIO_FORMAT_KEY)) === BIO_FORMAT;
  }

  async createKek(pin: string, opts?: { biometric?: boolean }): Promise<{ biometricEnabled: boolean }> {
    validateAppPin(pin);
    const k = getRandomBytes(32);
    const sealed = await sealLocalKey(this.keys, k, pin);
    try {
      await this.writeEnvelope(sealed.envelope);
      await this.writeDuress(dummyDuressRecord()); // a new PIN salt invalidates any old duress record
      await this.resetLockout();
      await this.dropBiometricCopy();
      await SecureStore.setItemAsync(SECURE_STORE_KEK_MODE_KEY, STORED_PIN);
      this.setCache(k, sealed.pinKey);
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

  private requireUnlocked(): string {
    if (!this.cachedPassphrase) throw new AppAuthError("KEK_MISSING", "Unlock the app first.");
    return this.cachedPassphrase;
  }

  async setRequiredPin(pin: string): Promise<void> {
    validateAppPin(pin);
    const hex = this.requireUnlocked();
    const sealed = await sealLocalKey(this.keys, hexToBytes(hex), pin);
    try {
      await this.writeEnvelope(sealed.envelope);
      await this.writeDuress(dummyDuressRecord());
      await this.resetLockout();
      this.setCache(hex, sealed.pinKey);
      const mode = await SecureStore.getItemAsync(SECURE_STORE_KEK_MODE_KEY);
      if (mode === STORED_LEGACY_BIOMETRIC || mode === STORED_PIN_BIOMETRIC) {
        // A legacy install keeps its fingerprint as the shortcut, but the old copy held K
        // itself: it is replaced by a copy of P (one prompt), or dropped if that fails.
        await this.renewBiometricCopy(sealed.pinKey);
      } else {
        await SecureStore.setItemAsync(SECURE_STORE_KEK_MODE_KEY, STORED_PIN);
      }
    } finally {
      sealed.pinKey.fill(0);
    }
  }

  async changePin(oldPin: string, newPin: string): Promise<{ biometricEnabled: boolean }> {
    validateAppPin(newPin);
    // Verifies the old PIN with the lockout (and upgrades an old blob to an envelope first).
    // A wrong old PIN leaves the unlocked session as it is.
    const hex = await this.unwrapWithPin(oldPin);
    const env = await this.readEnvelope();
    if (!env) throw new AppAuthError("KEK_MISSING");
    // Same pin salt and KDF settings: a duress PIN stays valid after the PIN change.
    const sealed = await rewrapLocalKey(this.keys, env, hexToBytes(hex), newPin, { keepPinKdf: true });
    try {
      const duress = await this.ensureDuressRecord();
      // The new app PIN equals the duress PIN: that duress PIN can no longer work — drop it
      // silently (never tell anyone whether one was set).
      if (await pinKeyMatchesDuress(this.keys, sealed.envelope, sealed.pinKey, duress)) await this.writeDuress(dummyDuressRecord());
      await this.writeEnvelope(sealed.envelope);
      await this.resetLockout();
      this.setCache(hex, sealed.pinKey);
      const mode = await SecureStore.getItemAsync(SECURE_STORE_KEK_MODE_KEY);
      if (mode !== STORED_PIN_BIOMETRIC) return { biometricEnabled: false };
      return { biometricEnabled: await this.renewBiometricCopy(sealed.pinKey) };
    } finally {
      sealed.pinKey.fill(0);
    }
  }

  async enableBiometric(): Promise<void> {
    this.requireUnlocked();
    if (!(await this.hasPinBlob())) throw new AppAuthError("PIN_REQUIRED");
    if (!this.cachedPinKey || !(await this.readEnvelope())) throw new AppAuthError("PIN_REQUIRED");
    await this.writeBiometricCopy(this.cachedPinKey);
    await SecureStore.setItemAsync(SECURE_STORE_KEK_MODE_KEY, STORED_PIN_BIOMETRIC);
  }

  async disableBiometric(): Promise<void> {
    if (!(await this.hasPinBlob())) throw new AppAuthError("PIN_REQUIRED");
    await this.fallBackToPinOnly();
  }

  clearCachedPassphrase(): void {
    this.lockGeneration++;
    this.cachedPassphrase = null;
    this.cachedPinKey?.fill(0);
    this.cachedPinKey = null;
  }

  hasCachedPassphrase(): boolean {
    return this.cachedPassphrase !== null;
  }

  async getPassphraseForDb(opts?: { pin?: string }): Promise<string> {
    if (this.cachedPassphrase) return this.cachedPassphrase;
    if (this.inflight) return this.inflight;

    const generation = this.lockGeneration;
    const run = this.loadPassphrase(opts).then((hex) => {
      if (generation !== this.lockGeneration) {
        // The app was locked while this unlock was running: nobody gets the key.
        this.clearCachedPassphrase();
        throw new AppAuthError("USER_CANCEL");
      }
      return hex;
    });
    this.inflight = run.finally(() => {
      this.inflight = null;
    });
    return this.inflight;
  }

  private async loadPassphrase(opts?: { pin?: string }): Promise<string> {
    const mode = await this.getLockMode();

    if (mode === "none") {
      throw new AppAuthError("KEK_MISSING");
    }

    if (opts?.pin && mode !== "biometric_only") return this.unwrapWithPin(opts.pin);
    if (mode === "pin") throw new AppAuthError("PIN_REQUIRED");
    if (mode === "biometric_only") return this.unwrapLegacyBiometric();
    // An old fingerprint copy holds K itself: never read it again; one PIN unlock upgrades it.
    if (!(await this.hasCurrentBiometricCopy())) throw new AppAuthError("PIN_UPGRADE_REQUIRED");
    return this.unwrapWithBiometric();
  }

  private async unwrapWithPin(pin: string): Promise<string> {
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
    const legacyRaw = env ? null : await SecureStore.getItemAsync(SECURE_STORE_PIN_WRAPPED_KEK_KEY);
    if (!env && !legacyRaw) throw new AppAuthError("KEK_MISSING");
    // Round 10: an envelope existed on this phone, so an old PIN-only blob is a downgrade, not a
    // legacy install. Refused before anything is counted (this is not a wrong PIN).
    if (!env && legacyRaw && (await this.envelopeEraStarted())) {
      throw new AppAuthError("DEVICE_KEY_GONE", undefined, "ENVELOPE_ERA");
    }
    const legacy = legacyRaw ? parsePinWrappedKek(legacyRaw) : null;
    // Phase 2 round 0: count the attempt as failed BEFORE the slow KDF, so killing the app while
    // it runs cannot skip the failure and its delay. Success resets it below.
    const failed = registerPinFailure(lockState, now);
    await SecureStore.setItemAsync(SECURE_STORE_PIN_LOCKOUT_KEY, serializePinLockoutState(failed));
    let key: Uint8Array;
    let pinKey: Uint8Array | null = null;
    try {
      if (env) {
        // One KDF pass, checked against the real envelope AND the duress record.
        const check = await checkLocalKeyPin(this.keys, env, pin, await this.readDuress());
        if (check.kind === "duress") {
          // Not a failed attempt: put the counter back, then the same silent wipe as at the limit.
          await SecureStore.setItemAsync(SECURE_STORE_PIN_LOCKOUT_KEY, serializePinLockoutState(lockState));
          await this.silentWipe("duress");
          throw new AppAuthError("SILENT_WIPE");
        }
        ({ key, pinKey } = check);
      } else {
        key = hexToBytes(await unwrapKekWithPin(legacy!, pin));
      }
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
        if (!env) {
          const sealed = await sealLocalKey(this.keys, key, pin);
          await this.writeEnvelope(sealed.envelope);
          pinKey = sealed.pinKey;
          if (!(await this.hasCurrentBiometricCopy())) await this.renewBiometricCopy(pinKey);
        } else if (localKeyNeedsKdfUpgrade(env)) {
          const sealed = await rewrapLocalKey(this.keys, env, key, pin);
          await this.writeEnvelope(sealed.envelope);
          pinKey?.fill(0);
          pinKey = sealed.pinKey;
          await this.renewBiometricCopy(pinKey);
        } else if (!(await this.hasCurrentBiometricCopy())) {
          // Envelope already there but the fingerprint copy is still an old copy of K.
          await this.renewBiometricCopy(pinKey!);
        }
      } catch {
        /* keep the current blob */
      }
      if (env) await this.markEnvelopeEra(); // envelopes written before round 10 get the marker now
      if (env) await this.ensureDuressRecord().catch(() => undefined); // installs from before round 4
      return this.setCache(key, pinKey);
    } finally {
      key.fill(0);
      pinKey?.fill(0);
    }
  }

  async confirmPin(pin: string): Promise<void> {
    if ((await this.getLockMode()) === "biometric_only") throw new AppAuthError("PIN_REQUIRED");
    await this.unwrapWithPin(pin);
  }

  async setDuressPin(realPin: string, duressPin: string): Promise<void> {
    validateAppPin(duressPin);
    if (duressPin === realPin) throw new AppAuthError("DURESS_PIN_INVALID");
    // Verifies the real PIN (lockout, limit, duress → wipe) and upgrades old blobs first.
    await this.unwrapWithPin(realPin);
    const env = await this.readEnvelope();
    if (!env) throw new AppAuthError("KEK_MISSING");
    // A pending KDF upgrade would change the pin salt and silently void the duress PIN.
    if (!localKeyUsesArgon2(env)) throw new AppAuthError("NATIVE_ARGON2_UNAVAILABLE");
    await this.writeDuress(await sealDuressRecord(this.keys, env, duressPin));
  }

  async removeDuressPin(realPin: string): Promise<void> {
    await this.unwrapWithPin(realPin);
    await this.writeDuress(dummyDuressRecord());
  }

  /** Fingerprint shortcut: P from the Strong-biometric copy, then H from this phone's hardware. */
  private async unwrapWithBiometric(): Promise<string> {
    await assertStrongBiometricForSecureStore();

    // Single biometric prompt: SecureStore requireAuthentication on read.
    // Do not also call LocalAuthentication.authenticateAsync.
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
    const env = await this.readEnvelope();
    if (!env) throw new AppAuthError("KEK_MISSING");
    const pinKey = hexToBytes(stored.slice(BIO_PREFIX.length));
    try {
      const key = await openLocalKeyWithPinKey(this.keys, env, pinKey);
      try {
        return this.setCache(key, pinKey);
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

  /** Legacy fingerprint-only install (no PIN yet): the copy holds K; setRequiredPin follows. */
  private async unwrapLegacyBiometric(): Promise<string> {
    await assertStrongBiometricForSecureStore();
    let hex: string | null;
    try {
      hex = await SecureStore.getItemAsync(SECURE_STORE_KEK_KEY, {
        requireAuthentication: true,
        authenticationPrompt: AUTH_PROMPT,
      });
    } catch (error) {
      throw mapSecureStoreAuthError(error);
    }
    if (!hex || !/^[0-9a-f]{64}$/i.test(hex)) throw new AppAuthError("KEK_MISSING");

    // Backfill present marker for installs that only had the mode key.
    if ((await SecureStore.getItemAsync(SECURE_STORE_KEK_PRESENT_KEY)) !== "1") {
      await SecureStore.setItemAsync(SECURE_STORE_KEK_PRESENT_KEY, "1");
    }
    return this.setCache(hex, null);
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
    this.inflight = null;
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
