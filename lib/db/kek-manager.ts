import { getRandomBytes } from "expo-crypto";
import type { NativeKeyVaultBridge } from "gdot-hardware-keys";

import { AppAuthError } from "@/lib/auth/app-auth-error";
import { detectSecretKindFromPin, saveSecretKind } from "@/lib/session/lock-prefs";
import { getBiometricCapability } from "@/lib/auth/biometric-capability";
import { validateAppPin, type PinInput } from "@/lib/crypto/pin-kek";
import { appHardwareKeys } from "@/lib/identity/app-hardware-keys";
import { LOCAL_KEY_WRAP_ALIAS, type HardwareKeys } from "@/lib/identity/hardware-keys";
import { appLockoutClock } from "@/lib/crypto/monotonic-clock";
import { type LockoutClock, type LockoutTime, type PinAttemptLimit } from "@/lib/crypto/pin-lockout";
import {
  SECURE_STORE_DURESS_KEY,
  SECURE_STORE_KEK_ACCESSIBILITY_MIGRATED_KEY,
  SECURE_STORE_KEK_BIO_FORMAT_KEY,
  SECURE_STORE_KEK_KEY,
  SECURE_STORE_KEK_MODE_KEY,
  SECURE_STORE_KEK_PRESENT_KEY,
  SECURE_STORE_LOCAL_KEY_ENVELOPE_KEY,
  SECURE_STORE_LOCK_PREFS_KEY,
  SECURE_STORE_PIN_ATTEMPT_LIMIT_KEY,
  SECURE_STORE_PIN_LOCKOUT_KEY,
  SECURE_STORE_PIN_WRAPPED_KEK_KEY,
} from "./constants";
import { dummyDuressRecord, parseDuressRecord } from "./duress-verifier";
import {
  localKeyBackend,
  localKeyUsesArgon2,
  parseLocalKeyEnvelope,
  pinKeyMatchesDuress,
  rewrapLocalKey,
  sealDuressRecord,
  sealLocalKey,
} from "./local-key-envelope";
import { bytesToHex } from "./sql-utils";
import { KekBiometricStore } from "./kek/biometric-store";
import { ensureDuressRecord, readDuressRaw, writeDuress } from "./kek/duress-store";
import {
  hasPinBlob,
  readEnvelope,
  readEnvelopeRaw,
  readStoredLockMode,
  writeEnvelope,
  writeStoredLockMode,
} from "./kek/envelope-store";
import {
  getPinAttemptLimit as readPinAttemptLimit,
  getPinAttemptStatus as readPinAttemptStatus,
  resetLockout,
  setPinAttemptLimit as writePinAttemptLimit,
} from "./kek/lockout-store";
import {
  migrateKekSecureStoreAccessibility,
  secureDelete,
  type AccessibilityMigrationResult,
} from "./kek/secure-storage";
import {
  BIO_SECRET_ALIAS,
  defaultBiometricByteStore,
  defaultNativeKeyVault,
  pinInputsEqual,
  pinToOwnedBytes,
  STORED_LEGACY_BIOMETRIC,
  STORED_PIN,
  STORED_PIN_BIOMETRIC,
  type BiometricByteStore,
  type DbUnlockCredential,
  type IKekManager,
  type KekManagerDeps,
  type LocalKeyProtection,
  type LockMode,
  type PinAttemptStatus,
  type SilentWipeReason,
} from "./kek/types";
import {
  tryUnwrapWithBiometricViaVault,
  tryUnwrapWithPinViaVault,
  unwrapWithBiometricBytes,
  unwrapWithPinBytes,
  type KekUnlockContext,
} from "./kek/unlock-flows";

export { BIO_SECRET_ALIAS };
export type {
  AccessibilityMigrationResult,
  BiometricByteStore,
  DbUnlockCredential,
  IKekManager,
  KekManagerDeps,
  LocalKeyProtection,
  LockMode,
  PinAttemptStatus,
  SilentWipeReason,
};

/**
 * App lock facade. The app PIN is REQUIRED for everyone. Phase 2 round 2 (D3): the DB key K is
 * stored only as a LocalKeyEnvelope = AES-GCM(HKDF(H ‖ Argon2id(PIN)), K), where H is held by
 * this phone's hardware key. All SecureStore writes flow through `./kek/secure-storage.ts` with
 * `WHEN_UNLOCKED_THIS_DEVICE_ONLY` (SEC-34), with a one-time silent migration after unlock.
 */
export class KekManager implements IKekManager {
  private readonly clock: LockoutClock;
  private readonly keys: HardwareKeys;
  private readonly bioByteStore: BiometricByteStore | null;
  private readonly nativeVault: NativeKeyVaultBridge | null;
  private readonly bioStore: KekBiometricStore;
  private readonly unlockCtx: KekUnlockContext;
  /** D-03 / SEC-09 Phase 2: opaque native key-vault handle (while non-null, cachedKeyBytes/cachedPinKey stay null). */
  private nativeVaultHandle: string | null = null;
  private attemptLimitHandler: ((reason: SilentWipeReason) => Promise<unknown>) | null = null;
  private attemptWipe: Promise<void> | null = null;
  /** SEC-09 Phase 2: zeroizable DB key K held in memory while unlocked. */
  private cachedKeyBytes: Uint8Array | null = null;
  /** P while unlocked (lets Settings add the fingerprint shortcut without asking for the PIN). */
  private cachedPinKey: Uint8Array | null = null;
  private inflight: Promise<void> | null = null;
  private accMigrationInflight: Promise<AccessibilityMigrationResult> | null = null;
  /** Bumped by every lock / cache clear: an unwrap started before it is discarded (SEC-15). */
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
    this.bioStore = new KekBiometricStore(this.bioByteStore, this.nativeVault);
    this.unlockCtx = {
      clock: this.clock,
      keys: this.keys,
      bioByteStore: this.bioByteStore,
      nativeVault: this.nativeVault,
      bioStore: this.bioStore,
      setVaultHandle: (handle) => this.setVaultHandle(handle),
      setCacheBytes: (k, pinKey) => this.setCacheBytes(k, pinKey),
      silentWipe: (reason) => this.silentWipe(reason),
    };
  }

  /** Presence only — never decrypts the auth-bound biometric copy. */
  async hasKek(): Promise<boolean> {
    const mode = await this.getLockMode();
    if (mode === "none") return false;
    return hasPinBlob();
  }

  /** Resolves the lock mode without decrypting the auth-bound copy. */
  async getLockMode(): Promise<LockMode> {
    const mode = await readStoredLockMode();
    if (mode === STORED_PIN) return "pin";
    if (mode === STORED_PIN_BIOMETRIC || mode === STORED_LEGACY_BIOMETRIC) {
      return (await hasPinBlob()) ? "pin_biometric" : "none";
    }
    if (await hasPinBlob()) {
      await writeStoredLockMode(STORED_PIN);
      return "pin";
    }
    return "none";
  }

  async canUseBiometric(): Promise<boolean> {
    return (await getBiometricCapability()).canUseStrongForSecureStore;
  }

  async getLocalKeyProtection(): Promise<LocalKeyProtection | null> {
    const env = await readEnvelope().catch(() => null);
    if (!env) return null;
    const backend = localKeyBackend(env);
    return backend === "native" ? "hardware" : backend === "software" ? "software" : null;
  }

  private setCachedKey(bytes: Uint8Array): void {
    this.cachedKeyBytes?.fill(0);
    this.cachedKeyBytes = Uint8Array.from(bytes);
  }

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
        await writeEnvelope(this.keys, parseLocalKeyEnvelope(res.envelopeJson));
        await writeDuress(dummyDuressRecord());
        await resetLockout();
        await this.bioStore.dropBiometricCopy();
        await writeStoredLockMode(STORED_PIN);
        this.setVaultHandle(res.vaultHandle);
        if (!opts?.biometric) return { biometricEnabled: false };
        try {
          await this.bioStore.writeVaultBiometricCopy(res.vaultHandle);
          await writeStoredLockMode(STORED_PIN_BIOMETRIC);
          return { biometricEnabled: true };
        } catch {
          await this.bioStore.dropBiometricCopy();
          return { biometricEnabled: false };
        }
      }
    }
    const k = getRandomBytes(32);
    const sealed = await sealLocalKey(this.keys, k, pin);
    try {
      await writeEnvelope(this.keys, sealed.envelope);
      await writeDuress(dummyDuressRecord());
      await resetLockout();
      await this.bioStore.dropBiometricCopy();
      await writeStoredLockMode(STORED_PIN);
      this.setCacheBytes(k, sealed.pinKey).fill(0);
      if (!opts?.biometric) return { biometricEnabled: false };
      try {
        await this.bioStore.writeBiometricCopy(sealed.pinKey);
        await writeStoredLockMode(STORED_PIN_BIOMETRIC);
        return { biometricEnabled: true };
      } catch {
        await this.bioStore.dropBiometricCopy();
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

  private copyCachedKey(): Uint8Array {
    if (!this.cachedKeyBytes) throw new AppAuthError("KEK_MISSING", "Unlock the app first.");
    return Uint8Array.from(this.cachedKeyBytes);
  }

  async changePin(oldPin: PinInput, newPin: PinInput): Promise<{ biometricEnabled: boolean }> {
    validateAppPin(newPin);
    const verified = await this.unwrapWithPinCredential(oldPin);
    if (verified.kind === "vault" && this.nativeVault) {
      const envRaw = await readEnvelopeRaw();
      if (!envRaw) throw new AppAuthError("KEK_MISSING");
      const duressRaw = await readDuressRaw();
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
      if (rw.duressMatched) await writeDuress(dummyDuressRecord());
      await writeEnvelope(this.keys, parseLocalKeyEnvelope(rw.envelopeJson));
      await resetLockout();
      this.setVaultHandle(verified.handle);
      const mode = await readStoredLockMode();
      await rememberSecretKind(newPin);
      if (mode !== STORED_PIN_BIOMETRIC) return { biometricEnabled: false };
      return { biometricEnabled: await this.bioStore.renewVaultBiometricCopy(verified.handle) };
    }
    if (verified.kind === "bytes") verified.bytes.fill(0);
    const k = this.copyCachedKey();
    let sealed: Awaited<ReturnType<typeof rewrapLocalKey>>;
    try {
      const env = await readEnvelope();
      if (!env) throw new AppAuthError("KEK_MISSING");
      sealed = await rewrapLocalKey(this.keys, env, k, newPin, { keepPinKdf: true });
    } catch (e) {
      k.fill(0);
      throw e;
    }
    try {
      const duress = await ensureDuressRecord();
      if (await pinKeyMatchesDuress(this.keys, sealed.envelope, sealed.pinKey, duress)) {
        await writeDuress(dummyDuressRecord());
      }
      await writeEnvelope(this.keys, sealed.envelope);
      await resetLockout();
      this.setCacheBytes(k, sealed.pinKey).fill(0);
      const mode = await readStoredLockMode();
      await rememberSecretKind(newPin);
      if (mode !== STORED_PIN_BIOMETRIC) return { biometricEnabled: false };
      return { biometricEnabled: await this.bioStore.renewBiometricCopy(sealed.pinKey) };
    } finally {
      sealed.pinKey.fill(0);
      k.fill(0);
    }
  }

  async enableBiometric(): Promise<void> {
    this.requireUnlocked();
    if (!(await hasPinBlob())) throw new AppAuthError("PIN_REQUIRED");
    if (!(await readEnvelope())) throw new AppAuthError("PIN_REQUIRED");
    if (this.nativeVaultHandle && this.nativeVault) {
      await this.bioStore.writeVaultBiometricCopy(this.nativeVaultHandle);
      await writeStoredLockMode(STORED_PIN_BIOMETRIC);
      return;
    }
    if (!this.cachedPinKey) throw new AppAuthError("PIN_REQUIRED");
    await this.bioStore.writeBiometricCopy(this.cachedPinKey);
    await writeStoredLockMode(STORED_PIN_BIOMETRIC);
  }

  async disableBiometric(): Promise<void> {
    if (!(await hasPinBlob())) throw new AppAuthError("PIN_REQUIRED");
    await this.bioStore.fallBackToPinOnly();
  }

  clearCachedPassphrase(): void {
    this.lockGeneration++;
    if (this.nativeVaultHandle) {
      const handle = this.nativeVaultHandle;
      this.nativeVaultHandle = null;
      this.nativeVault?.releaseVault(handle);
    }
    this.cachedKeyBytes?.fill(0);
    this.cachedKeyBytes = null;
    this.cachedPinKey?.fill(0);
    this.cachedPinKey = null;
  }

  hasCachedPassphrase(): boolean {
    return this.nativeVaultHandle !== null || this.cachedKeyBytes !== null;
  }

  private runAccessibilityMigrationOnce(): Promise<AccessibilityMigrationResult> {
    if (!this.accMigrationInflight) {
      this.accMigrationInflight = migrateKekSecureStoreAccessibility().finally(() => {
        this.accMigrationInflight = null;
      });
    }
    return this.accMigrationInflight;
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
    // SEC-34: best-effort one-time silent migration of non-auth kek items to *_THIS_DEVICE_ONLY.
    await this.runAccessibilityMigrationOnce().catch(() => undefined);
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
    if (mode === "none") throw new AppAuthError("KEK_MISSING");
    if (opts?.pin !== undefined) return this.unwrapWithPinCredential(opts.pin);
    if (mode === "pin") throw new AppAuthError("PIN_REQUIRED");
    if (!(await this.bioStore.hasCurrentBiometricCopy())) throw new AppAuthError("PIN_UPGRADE_REQUIRED");
    return this.unwrapWithBiometricCredential();
  }

  private async unwrapWithPinCredential(pin: PinInput): Promise<DbUnlockCredential> {
    if (this.nativeVault) {
      const vaultHandle = await tryUnwrapWithPinViaVault(this.unlockCtx, pin);
      if (vaultHandle !== null) return { kind: "vault", handle: vaultHandle };
    }
    return { kind: "bytes", bytes: await unwrapWithPinBytes(this.unlockCtx, pin) };
  }

  private async unwrapWithBiometricCredential(): Promise<DbUnlockCredential> {
    if (this.nativeVault) {
      const vaultHandle = await tryUnwrapWithBiometricViaVault(this.unlockCtx);
      if (vaultHandle !== null) return { kind: "vault", handle: vaultHandle };
    }
    return { kind: "bytes", bytes: await unwrapWithBiometricBytes(this.unlockCtx) };
  }

  async confirmPin(pin: PinInput): Promise<void> {
    if ((await this.getLockMode()) === "none") throw new AppAuthError("PIN_REQUIRED");
    const verified = await this.unwrapWithPinCredential(pin);
    if (verified.kind === "bytes") verified.bytes.fill(0);
  }

  async setDuressPin(realPin: PinInput, duressPin: PinInput): Promise<void> {
    validateAppPin(duressPin);
    if (pinInputsEqual(duressPin, realPin)) throw new AppAuthError("DURESS_PIN_INVALID");
    const verified = await this.unwrapWithPinCredential(realPin);
    if (verified.kind === "bytes") verified.bytes.fill(0);
    const envRaw = await readEnvelopeRaw();
    if (!envRaw) throw new AppAuthError("KEK_MISSING");
    const env = parseLocalKeyEnvelope(envRaw);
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
      await writeDuress(parsed);
      return;
    }
    await writeDuress(await sealDuressRecord(this.keys, env, duressPin));
  }

  async removeDuressPin(realPin: PinInput): Promise<void> {
    const verified = await this.unwrapWithPinCredential(realPin);
    if (verified.kind === "bytes") verified.bytes.fill(0);
    await writeDuress(dummyDuressRecord());
  }

  async getPinAttemptLimit(): Promise<PinAttemptLimit> {
    return readPinAttemptLimit();
  }

  async setPinAttemptLimit(limit: PinAttemptLimit): Promise<void> {
    this.requireUnlocked();
    await writePinAttemptLimit(limit);
  }

  async getPinAttemptStatus(): Promise<PinAttemptStatus> {
    return readPinAttemptStatus(this.clock());
  }

  setAttemptLimitHandler(handler: ((reason: SilentWipeReason) => Promise<unknown>) | null): void {
    this.attemptLimitHandler = handler;
  }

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
    this.accMigrationInflight = null;
    await this.bioByteStore?.deleteBiometricSecret(BIO_SECRET_ALIAS).catch(() => undefined);
    await secureDelete(SECURE_STORE_KEK_KEY);
    await secureDelete(SECURE_STORE_LOCAL_KEY_ENVELOPE_KEY);
    await secureDelete(SECURE_STORE_PIN_WRAPPED_KEK_KEY);
    await secureDelete(SECURE_STORE_KEK_MODE_KEY);
    await secureDelete(SECURE_STORE_KEK_PRESENT_KEY);
    await secureDelete(SECURE_STORE_KEK_BIO_FORMAT_KEY);
    await secureDelete(SECURE_STORE_PIN_LOCKOUT_KEY);
    await secureDelete(SECURE_STORE_PIN_ATTEMPT_LIMIT_KEY);
    await secureDelete(SECURE_STORE_DURESS_KEY);
    await secureDelete(SECURE_STORE_LOCK_PREFS_KEY);
    await secureDelete(SECURE_STORE_KEK_ACCESSIBILITY_MIGRATED_KEY);
    await this.keys.deleteKey(LOCAL_KEY_WRAP_ALIAS).catch(() => undefined);
  }
}

export const kekManager = new KekManager();

/**
 * After a successful PIN change, remember whether the new secret is a numeric PIN or a password so
 * the lock screen shows the matching input. Bytes are inspected directly (no intermediate string).
 * A storage failure must not turn an already-completed PIN change into an error.
 */
async function rememberSecretKind(newPin: PinInput): Promise<void> {
  try {
    await saveSecretKind(detectSecretKindFromPin(newPin));
  } catch {
    // Keep the previous preference; the lock screen falls back to offering both inputs if unset.
  }
}
