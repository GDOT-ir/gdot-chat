import * as SecureStore from "expo-secure-store";
import { getRandomBytes } from "expo-crypto";

import { AppAuthError } from "@/lib/auth/app-auth-error";
import {
  assertStrongBiometricForSecureStore,
  getBiometricCapability,
  mapSecureStoreAuthError,
} from "@/lib/auth/biometric-capability";
import {
  needsPinKdfUpgrade,
  parsePinWrappedKek,
  serializePinWrappedKek,
  unwrapKekWithPin,
  validateAppPin,
  wrapKekWithPin,
} from "@/lib/crypto/pin-kek";
import {
  assertPinUnlockAllowed,
  parsePinLockoutState,
  registerPinFailure,
  registerPinSuccess,
  serializePinLockoutState,
  type Clock,
} from "@/lib/crypto/pin-lockout";
import {
  SECURE_STORE_KEK_KEY,
  SECURE_STORE_KEK_MODE_KEY,
  SECURE_STORE_KEK_PRESENT_KEY,
  SECURE_STORE_PIN_LOCKOUT_KEY,
  SECURE_STORE_PIN_WRAPPED_KEK_KEY,
} from "./constants";
import { bytesToHex } from "./sql-utils";

const AUTH_PROMPT = "Unlock Gdot Chat";

/**
 * App lock (round 5): the app PIN is REQUIRED for everyone and always unwraps the DB KEK.
 * Fingerprint is an optional shortcut on top — a second copy of the same KEK behind a Strong
 * biometric (SecureStore requireAuthentication) — so it can never be the only factor.
 *  - "pin":            PIN only.
 *  - "pin_biometric":  PIN + fingerprint shortcut (either unlocks).
 *  - "biometric_only": legacy install from before round 5 (fingerprint only, no PIN). It must
 *                      set a PIN right after its next biometric unlock (setRequiredPin), with
 *                      the same KEK, so no data is lost.
 */
export type LockMode = "none" | "pin" | "pin_biometric" | "biometric_only";

/** Stored values of SECURE_STORE_KEK_MODE_KEY ("biometric" = legacy fingerprint-only). */
const STORED_PIN = "pin";
const STORED_PIN_BIOMETRIC = "pin_biometric";
const STORED_LEGACY_BIOMETRIC = "biometric";

export interface IKekManager {
  hasKek(): Promise<boolean>;
  getLockMode(): Promise<LockMode>;
  /**
   * New KEK, always wrapped by `pin`. With `biometric: true` and a usable Strong biometric the
   * fingerprint shortcut is added as well (one prompt); if that fails the PIN-only KEK stays.
   */
  createKek(pin: string, opts?: { biometric?: boolean }): Promise<{ biometricEnabled: boolean }>;
  /** Unwrap with the PIN when given; without it, use the fingerprint shortcut if enabled. */
  getPassphraseForDb(opts?: { pin?: string }): Promise<string>;
  /** Legacy fingerprint-only install: add the required PIN. The KEK must be unlocked (cached). */
  setRequiredPin(pin: string): Promise<void>;
  /** Add the fingerprint shortcut (KEK must be unlocked; one biometric prompt). */
  enableBiometric(): Promise<void>;
  /** Remove the fingerprint shortcut; the PIN keeps working. Refused without a PIN. */
  disableBiometric(): Promise<void>;
  /** Is a Strong biometric usable on this phone right now? */
  canUseBiometric(): Promise<boolean>;
  clearCachedPassphrase(): void;
  /** True when an unwrapped passphrase is held in memory (warm session). */
  hasCachedPassphrase(): boolean;
  wipeKek(): Promise<void>;
}

export type KekManagerDeps = {
  clock?: Clock;
};

export class KekManager implements IKekManager {
  private readonly clock: Clock;
  private cachedPassphrase: string | null = null;
  private inflight: Promise<string> | null = null;

  constructor(deps: KekManagerDeps = {}) {
    this.clock = deps.clock ?? (() => Date.now());
  }

  private async hasPinBlob(): Promise<boolean> {
    return (await SecureStore.getItemAsync(SECURE_STORE_PIN_WRAPPED_KEK_KEY)) !== null;
  }

  /** Presence only — never decrypts the auth-bound biometric KEK. */
  async hasKek(): Promise<boolean> {
    const mode = await this.getLockMode();
    if (mode === "none") return false;
    if (mode === "biometric_only") return true;
    return this.hasPinBlob();
  }

  /**
   * Resolves the lock mode without decrypting the auth-bound KEK.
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
    // Legacy biometric: non-auth present marker only (never probe the KEK key).
    if ((await SecureStore.getItemAsync(SECURE_STORE_KEK_PRESENT_KEY)) === "1") {
      await SecureStore.setItemAsync(SECURE_STORE_KEK_MODE_KEY, STORED_LEGACY_BIOMETRIC);
      return "biometric_only";
    }
    return "none";
  }

  async canUseBiometric(): Promise<boolean> {
    return (await getBiometricCapability()).canUseStrongForSecureStore;
  }

  private async writePinBlob(hex: string, pin: string): Promise<void> {
    const blob = await wrapKekWithPin(hex, pin);
    await SecureStore.setItemAsync(SECURE_STORE_PIN_WRAPPED_KEK_KEY, serializePinWrappedKek(blob));
    await SecureStore.setItemAsync(SECURE_STORE_PIN_LOCKOUT_KEY, serializePinLockoutState(registerPinSuccess()));
  }

  /** Store the biometric copy of `hex` (single prompt on write). */
  private async writeBiometricCopy(hex: string): Promise<void> {
    await assertStrongBiometricForSecureStore();
    try {
      await SecureStore.setItemAsync(SECURE_STORE_KEK_KEY, hex, {
        requireAuthentication: true,
        authenticationPrompt: AUTH_PROMPT,
      });
    } catch (error) {
      throw mapSecureStoreAuthError(error);
    }
    await SecureStore.setItemAsync(SECURE_STORE_KEK_PRESENT_KEY, "1");
  }

  async createKek(pin: string, opts?: { biometric?: boolean }): Promise<{ biometricEnabled: boolean }> {
    validateAppPin(pin);
    const hex = bytesToHex(getRandomBytes(32));
    await this.writePinBlob(hex, pin);
    await SecureStore.setItemAsync(SECURE_STORE_KEK_MODE_KEY, STORED_PIN);
    this.cachedPassphrase = hex;
    if (!opts?.biometric) return { biometricEnabled: false };
    try {
      await this.writeBiometricCopy(hex);
      await SecureStore.setItemAsync(SECURE_STORE_KEK_MODE_KEY, STORED_PIN_BIOMETRIC);
      return { biometricEnabled: true };
    } catch {
      // The PIN-only KEK stays; fingerprint can be turned on later in Settings.
      await SecureStore.deleteItemAsync(SECURE_STORE_KEK_KEY);
      await SecureStore.deleteItemAsync(SECURE_STORE_KEK_PRESENT_KEY);
      return { biometricEnabled: false };
    }
  }

  private requireUnlocked(): string {
    if (!this.cachedPassphrase) throw new AppAuthError("KEK_MISSING", "Unlock the app first.");
    return this.cachedPassphrase;
  }

  async setRequiredPin(pin: string): Promise<void> {
    validateAppPin(pin);
    const hex = this.requireUnlocked();
    await this.writePinBlob(hex, pin);
    const mode = await SecureStore.getItemAsync(SECURE_STORE_KEK_MODE_KEY);
    // A legacy biometric install keeps its fingerprint as the optional shortcut.
    await SecureStore.setItemAsync(
      SECURE_STORE_KEK_MODE_KEY,
      mode === STORED_LEGACY_BIOMETRIC || mode === STORED_PIN_BIOMETRIC ? STORED_PIN_BIOMETRIC : STORED_PIN,
    );
  }

  async enableBiometric(): Promise<void> {
    const hex = this.requireUnlocked();
    if (!(await this.hasPinBlob())) throw new AppAuthError("PIN_REQUIRED");
    await this.writeBiometricCopy(hex);
    await SecureStore.setItemAsync(SECURE_STORE_KEK_MODE_KEY, STORED_PIN_BIOMETRIC);
  }

  async disableBiometric(): Promise<void> {
    if (!(await this.hasPinBlob())) throw new AppAuthError("PIN_REQUIRED");
    await SecureStore.deleteItemAsync(SECURE_STORE_KEK_KEY);
    await SecureStore.deleteItemAsync(SECURE_STORE_KEK_PRESENT_KEY);
    await SecureStore.setItemAsync(SECURE_STORE_KEK_MODE_KEY, STORED_PIN);
  }

  clearCachedPassphrase(): void {
    this.cachedPassphrase = null;
  }

  hasCachedPassphrase(): boolean {
    return this.cachedPassphrase !== null;
  }

  async getPassphraseForDb(opts?: { pin?: string }): Promise<string> {
    if (this.cachedPassphrase) return this.cachedPassphrase;
    if (this.inflight) return this.inflight;

    const run = this.loadPassphrase(opts).then((hex) => {
      this.cachedPassphrase = hex;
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
    return this.unwrapWithBiometric();
  }

  private async unwrapWithPin(pin: string): Promise<string> {
    const now = this.clock();
    const lockRaw = await SecureStore.getItemAsync(SECURE_STORE_PIN_LOCKOUT_KEY);
    const lockState = parsePinLockoutState(lockRaw);
    assertPinUnlockAllowed(lockState, now);

    const raw = await SecureStore.getItemAsync(SECURE_STORE_PIN_WRAPPED_KEK_KEY);
    if (!raw) throw new AppAuthError("KEK_MISSING");
    const blob = parsePinWrappedKek(raw);
    // Phase 2 round 0: count the attempt as failed BEFORE the slow KDF, so killing the app while
    // scrypt runs (0.5–2 s) cannot skip the failure and its delay. Success resets it below.
    const failed = registerPinFailure(lockState, now);
    await SecureStore.setItemAsync(SECURE_STORE_PIN_LOCKOUT_KEY, serializePinLockoutState(failed));
    try {
      const kekHex = await unwrapKekWithPin(blob, pin);
      await SecureStore.setItemAsync(SECURE_STORE_PIN_LOCKOUT_KEY, serializePinLockoutState(registerPinSuccess()));
      if (needsPinKdfUpgrade(blob)) {
        const upgraded = await wrapKekWithPin(kekHex, pin);
        await SecureStore.setItemAsync(SECURE_STORE_PIN_WRAPPED_KEK_KEY, serializePinWrappedKek(upgraded));
      }
      return kekHex;
    } catch (e) {
      if (e instanceof AppAuthError && e.code === "AUTH_FAILED") {
        assertPinUnlockAllowed(failed, now);
      } else {
        // Not a wrong PIN (e.g. native scrypt unavailable): the attempt does not count.
        await SecureStore.setItemAsync(SECURE_STORE_PIN_LOCKOUT_KEY, serializePinLockoutState(lockState));
      }
      throw e;
    }
  }

  private async unwrapWithBiometric(): Promise<string> {
    await assertStrongBiometricForSecureStore();

    // Single biometric prompt: SecureStore requireAuthentication on read.
    // Do not also call LocalAuthentication.authenticateAsync.
    let hex: string | null;
    try {
      hex = await SecureStore.getItemAsync(SECURE_STORE_KEK_KEY, {
        requireAuthentication: true,
        authenticationPrompt: AUTH_PROMPT,
      });
    } catch (error) {
      throw mapSecureStoreAuthError(error);
    }

    if (!hex) throw new AppAuthError("KEK_MISSING");

    // Backfill present marker for installs that only had the mode key.
    const present = await SecureStore.getItemAsync(
      SECURE_STORE_KEK_PRESENT_KEY,
    );
    if (present !== "1") {
      await SecureStore.setItemAsync(SECURE_STORE_KEK_PRESENT_KEY, "1");
    }

    return hex;
  }

  async wipeKek(): Promise<void> {
    this.cachedPassphrase = null;
    this.inflight = null;
    await SecureStore.deleteItemAsync(SECURE_STORE_KEK_KEY);
    await SecureStore.deleteItemAsync(SECURE_STORE_PIN_WRAPPED_KEK_KEY);
    await SecureStore.deleteItemAsync(SECURE_STORE_KEK_MODE_KEY);
    await SecureStore.deleteItemAsync(SECURE_STORE_KEK_PRESENT_KEY);
    await SecureStore.deleteItemAsync(SECURE_STORE_PIN_LOCKOUT_KEY);
  }
}

export const kekManager = new KekManager();
