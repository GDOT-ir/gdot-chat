import type { NativeKeyVaultBridge } from "gdot-hardware-keys";

import { AppAuthError } from "@/lib/auth/app-auth-error";
import { withBiometricPromptSuppression } from "@/lib/session/app-lock-store";
import {
  assertStrongBiometricForSecureStore,
  mapSecureStoreAuthError,
} from "@/lib/auth/biometric-capability";
import { type PinInput } from "@/lib/crypto/pin-kek";
import {
  assertPinUnlockAllowed,
  attemptsLeft,
  normalizePinLockoutState,
  parsePinLockoutState,
  registerPinFailure,
  type LockoutClock,
  type PinAttemptLimit,
} from "@/lib/crypto/pin-lockout";
import { type HardwareKeys } from "@/lib/identity/hardware-keys";
import {
  checkLocalKeyPin,
  localKeyBackend,
  localKeyNeedsKdfUpgrade,
  openLocalKeyWithPinKey,
  parseLocalKeyEnvelope,
  rewrapLocalKey,
} from "../local-key-envelope";
import { hexToBytes } from "../sql-utils";
import type { KekBiometricStore } from "./biometric-store";
import { ensureDuressRecord, readDuress, readDuressRaw } from "./duress-store";
import {
  envelopeEraStarted,
  markEnvelopeEra,
  readEnvelope,
  readEnvelopeRaw,
  readLegacyPinBlobRaw,
  writeEnvelope,
} from "./envelope-store";
import { getPinAttemptLimit, readLockoutRaw, resetLockout, writeLockoutState } from "./lockout-store";
import {
  AUTH_PROMPT,
  BIO_FORMAT_BYTES,
  BIO_PREFIX,
  BIO_SECRET_ALIAS,
  isInvalidatedBiometricError,
  pinToOwnedBytes,
  type BiometricByteStore,
  type SilentWipeReason,
} from "./types";

export interface KekUnlockContext {
  readonly clock: LockoutClock;
  readonly keys: HardwareKeys;
  readonly bioByteStore: BiometricByteStore | null;
  readonly nativeVault: NativeKeyVaultBridge | null;
  readonly bioStore: KekBiometricStore;
  setVaultHandle(handle: string): string;
  setCacheBytes(k: Uint8Array, pinKey: Uint8Array | null): Uint8Array;
  silentWipe(reason: SilentWipeReason): Promise<void>;
}

export async function tryUnwrapWithPinViaVault(
  ctx: KekUnlockContext,
  pin: PinInput,
): Promise<string | null> {
  const vault = ctx.nativeVault!;
  const now = ctx.clock();
  const lockRaw = await readLockoutRaw();
  const lockState = normalizePinLockoutState(parsePinLockoutState(lockRaw), now);
  if (lockState.failedCount > 0) {
    await writeLockoutState(lockState);
  }
  assertPinUnlockAllowed(lockState, now);
  const limit: PinAttemptLimit = await getPinAttemptLimit();

  const envRaw = await readEnvelopeRaw();
  if (!envRaw) {
    const legacyRaw = await readLegacyPinBlobRaw();
    if (!legacyRaw) throw new AppAuthError("KEK_MISSING");
    throw new AppAuthError(
      "DEVICE_KEY_GONE",
      undefined,
      (await envelopeEraStarted(ctx.keys)) ? "ENVELOPE_ERA" : "LEGACY_PIN_BLOB",
    );
  }

  const failed = registerPinFailure(lockState, now);
  await writeLockoutState(failed);
  const duressRaw = await readDuressRaw();
  const pinBytes = pinToOwnedBytes(pin);
  try {
    const res = await vault.unlockWithPin(pinBytes, envRaw, duressRaw);
    if (res.status === "unsupported_backend") {
      await writeLockoutState(lockState);
      return null;
    }
    if (res.status === "duress") {
      await writeLockoutState(lockState);
      await ctx.silentWipe("duress");
      throw new AppAuthError("SILENT_WIPE");
    }
    if (res.status === "wrong_pin") {
      if (attemptsLeft(failed, limit) === 0) {
        await ctx.silentWipe("attempt-limit");
        throw new AppAuthError("ATTEMPTS_EXHAUSTED");
      }
      assertPinUnlockAllowed(failed, now);
      throw new AppAuthError("AUTH_FAILED");
    }
    if (res.status === "device_key_gone") {
      await writeLockoutState(lockState);
      throw new AppAuthError("DEVICE_KEY_GONE", undefined, res.detail);
    }
    if (res.status === "pin_invalid") {
      await writeLockoutState(lockState);
      throw new AppAuthError("PIN_INVALID", res.message);
    }
    if (res.status !== "ok") {
      await writeLockoutState(lockState);
      throw new AppAuthError("UNKNOWN", res.status === "corrupt" ? res.message : "Corrupt local key envelope");
    }

    await resetLockout();
    try {
      if (res.needsKdfUpgrade) {
        const rw = await vault.rewrapEnvelope(res.vaultHandle, pinBytes, envRaw, false, null);
        if (rw.status === "ok" && rw.envelopeJson) {
          await writeEnvelope(ctx.keys, parseLocalKeyEnvelope(rw.envelopeJson));
          await ctx.bioStore.renewVaultBiometricCopy(res.vaultHandle);
        }
      } else if (!(await ctx.bioStore.hasCurrentBiometricCopy())) {
        await ctx.bioStore.renewVaultBiometricCopy(res.vaultHandle);
      }
    } catch {
      /* keep current envelope */
    }
    await markEnvelopeEra(ctx.keys);
    await ensureDuressRecord().catch(() => undefined);
    return ctx.setVaultHandle(res.vaultHandle);
  } finally {
    pinBytes.fill(0);
  }
}

export async function unwrapWithPinBytes(
  ctx: KekUnlockContext,
  pin: PinInput,
): Promise<Uint8Array> {
  const now = ctx.clock();
  const lockRaw = await readLockoutRaw();
  // Re-anchored at this boot's monotonic time (a reboot restarts the remaining delay).
  const lockState = normalizePinLockoutState(parsePinLockoutState(lockRaw), now);
  if (lockState.failedCount > 0) {
    await writeLockoutState(lockState);
  }
  assertPinUnlockAllowed(lockState, now);
  const limit = await getPinAttemptLimit();

  const env = await readEnvelope();
  if (!env) {
    const legacyRaw = await readLegacyPinBlobRaw();
    if (!legacyRaw) throw new AppAuthError("KEK_MISSING");
    // P2-20: legacy PIN-only blob fallback removed. Refuse unconditionally before anything is
    // counted (not a wrong PIN) and without writing anything.
    throw new AppAuthError(
      "DEVICE_KEY_GONE",
      undefined,
      (await envelopeEraStarted(ctx.keys)) ? "ENVELOPE_ERA" : "LEGACY_PIN_BLOB",
    );
  }
  // Phase 2 round 0: count the attempt as failed BEFORE the slow KDF, so killing the app while
  // it runs cannot skip the failure and its delay. Success resets it below.
  const failed = registerPinFailure(lockState, now);
  await writeLockoutState(failed);
  let key: Uint8Array;
  let pinKey: Uint8Array;
  try {
    // One KDF pass, checked against the real envelope AND the duress record.
    const check = await checkLocalKeyPin(ctx.keys, env, pin, await readDuress());
    if (check.kind === "duress") {
      // Not a failed attempt: put the counter back, then the same silent wipe as at the limit.
      await writeLockoutState(lockState);
      await ctx.silentWipe("duress");
      throw new AppAuthError("SILENT_WIPE");
    }
    ({ key, pinKey } = check);
    await resetLockout();
  } catch (e) {
    // Duress: everything (the counter too) is already gone; write nothing back.
    if (e instanceof AppAuthError && e.code === "SILENT_WIPE") throw e;
    if (e instanceof AppAuthError && e.code === "AUTH_FAILED") {
      if (attemptsLeft(failed, limit) === 0) {
        await ctx.silentWipe("attempt-limit");
        throw new AppAuthError("ATTEMPTS_EXHAUSTED");
      }
      assertPinUnlockAllowed(failed, now);
    } else {
      // Not a wrong PIN (native KDF unavailable, this phone's secure key gone…): does not count.
      await writeLockoutState(lockState);
    }
    throw e;
  }

  try {
    // Upgrades after a verified PIN. Best effort: a failure keeps the current blob (retried on
    // the next unlock) and never blocks the unlock itself.
    try {
      if (localKeyNeedsKdfUpgrade(env)) {
        const sealed = await rewrapLocalKey(ctx.keys, env, key, pin);
        await writeEnvelope(ctx.keys, sealed.envelope);
        pinKey.fill(0);
        pinKey = sealed.pinKey;
        await ctx.bioStore.renewBiometricCopy(pinKey);
      } else if (!(await ctx.bioStore.hasCurrentBiometricCopy())) {
        // Envelope already there but the fingerprint copy is still an old copy of K.
        await ctx.bioStore.renewBiometricCopy(pinKey);
      }
    } catch {
      /* keep the current envelope */
    }
    await markEnvelopeEra(ctx.keys); // envelopes written before round 10 get the marker now
    await ensureDuressRecord().catch(() => undefined); // installs from before round 4
    return ctx.setCacheBytes(key, pinKey);
  } finally {
    key.fill(0);
    pinKey.fill(0);
  }
}

export async function tryUnwrapWithBiometricViaVault(
  ctx: KekUnlockContext,
): Promise<string | null> {
  const vault = ctx.nativeVault!;
  await assertStrongBiometricForSecureStore();
  const envRaw = await readEnvelopeRaw();
  if (!envRaw) throw new AppAuthError("KEK_MISSING");
  const parsedEnv = parseLocalKeyEnvelope(envRaw);
  if (localKeyBackend(parsedEnv) !== "native") return null;

  const fmt = await ctx.bioStore.readBiometricFormat();
  const hasNativeBio =
    fmt === BIO_FORMAT_BYTES ||
    (ctx.bioByteStore !== null && (await ctx.bioByteStore.hasBiometricSecret(BIO_SECRET_ALIAS).catch(() => false)));

  if (hasNativeBio) {
    let res: Awaited<ReturnType<NativeKeyVaultBridge["unlockWithBiometric"]>>;
    try {
      res = await withBiometricPromptSuppression(() => vault.unlockWithBiometric(BIO_SECRET_ALIAS, AUTH_PROMPT, envRaw));
    } catch (error) {
      if (isInvalidatedBiometricError(error)) {
        await ctx.bioStore.fallBackToPinOnly();
        throw new AppAuthError("BIOMETRIC_RESET");
      }
      throw mapSecureStoreAuthError(error);
    }
    if (res.status === "unsupported_backend") return null;
    if (res.status === "biometric_missing" || res.status === "wrong_pin") {
      await ctx.bioStore.fallBackToPinOnly();
      throw new AppAuthError("BIOMETRIC_RESET");
    }
    if (res.status === "device_key_gone") throw new AppAuthError("DEVICE_KEY_GONE", undefined, res.detail);
    if (res.status !== "ok") throw new AppAuthError("UNKNOWN", "Corrupt local key envelope");
    return ctx.setVaultHandle(res.vaultHandle);
  }

  let stored: string | null;
  try {
    stored = await ctx.bioStore.readLegacyBiometricSecret();
  } catch (error) {
    if (isInvalidatedBiometricError(error)) {
      await ctx.bioStore.fallBackToPinOnly();
      throw new AppAuthError("BIOMETRIC_RESET");
    }
    throw mapSecureStoreAuthError(error);
  }
  if (!stored || !stored.startsWith(BIO_PREFIX) || !/^[0-9a-f]{64,}$/i.test(stored.slice(BIO_PREFIX.length))) {
    await ctx.bioStore.fallBackToPinOnly();
    throw new AppAuthError("BIOMETRIC_RESET");
  }
  const pinKey = hexToBytes(stored.slice(BIO_PREFIX.length));
  try {
    const res = await vault.unlockWithLegacyPinKey(pinKey, envRaw);
    if (res.status === "unsupported_backend") return null;
    if (res.status === "wrong_pin") {
      await ctx.bioStore.fallBackToPinOnly();
      throw new AppAuthError("BIOMETRIC_RESET");
    }
    if (res.status === "device_key_gone") throw new AppAuthError("DEVICE_KEY_GONE", undefined, res.detail);
    if (res.status !== "ok") throw new AppAuthError("UNKNOWN", "Corrupt local key envelope");
    const handle = ctx.setVaultHandle(res.vaultHandle);
    await ctx.bioStore.writeVaultBiometricCopy(handle).catch(() => undefined);
    return handle;
  } finally {
    pinKey.fill(0);
  }
}

/** Fingerprint shortcut: P from the Strong-biometric copy, then H from this phone's hardware. */
export async function unwrapWithBiometricBytes(
  ctx: KekUnlockContext,
): Promise<Uint8Array> {
  await assertStrongBiometricForSecureStore();

  const fmt = await ctx.bioStore.readBiometricFormat();
  const useNativeByteStore =
    ctx.bioByteStore !== null &&
    (fmt === BIO_FORMAT_BYTES || (await ctx.bioByteStore.hasBiometricSecret(BIO_SECRET_ALIAS).catch(() => false)));

  let pinKey: Uint8Array;
  let migratedFromLegacy = false;

  if (useNativeByteStore && ctx.bioByteStore) {
    let raw: Uint8Array | null;
    try {
      const byteStore = ctx.bioByteStore;
      raw = await withBiometricPromptSuppression(() => byteStore.readBiometricSecret(BIO_SECRET_ALIAS, AUTH_PROMPT));
    } catch (error) {
      if (isInvalidatedBiometricError(error)) {
        await ctx.bioStore.fallBackToPinOnly();
        throw new AppAuthError("BIOMETRIC_RESET");
      }
      throw mapSecureStoreAuthError(error);
    }
    if (!raw || raw.length < 32) {
      raw?.fill(0);
      await ctx.bioStore.fallBackToPinOnly();
      throw new AppAuthError("BIOMETRIC_RESET");
    }
    pinKey = raw;
  } else {
    // Legacy SecureStore "p1:" hex path (or environments without native biometric byte store).
    let stored: string | null;
    try {
      stored = await ctx.bioStore.readLegacyBiometricSecret();
    } catch (error) {
      if (isInvalidatedBiometricError(error)) {
        await ctx.bioStore.fallBackToPinOnly();
        throw new AppAuthError("BIOMETRIC_RESET");
      }
      throw mapSecureStoreAuthError(error);
    }
    if (!stored || !stored.startsWith(BIO_PREFIX) || !/^[0-9a-f]{64,}$/i.test(stored.slice(BIO_PREFIX.length))) {
      await ctx.bioStore.fallBackToPinOnly();
      throw new AppAuthError("BIOMETRIC_RESET");
    }
    pinKey = hexToBytes(stored.slice(BIO_PREFIX.length));
    migratedFromLegacy = ctx.bioByteStore !== null;
  }

  const env = await readEnvelope();
  if (!env) {
    pinKey.fill(0);
    throw new AppAuthError("KEK_MISSING");
  }
  try {
    const key = await openLocalKeyWithPinKey(ctx.keys, env, pinKey);
    try {
      const out = ctx.setCacheBytes(key, pinKey);
      if (migratedFromLegacy && ctx.bioByteStore) {
        // One-time seamless migration from legacy SecureStore hex to raw-byte hardware storage.
        await ctx.bioStore.writeBiometricCopy(pinKey).catch(() => undefined);
      }
      return out;
    } finally {
      key.fill(0);
    }
  } catch (e) {
    if (e instanceof AppAuthError && e.code === "AUTH_FAILED") {
      await ctx.bioStore.fallBackToPinOnly();
      throw new AppAuthError("BIOMETRIC_RESET");
    }
    throw e;
  } finally {
    pinKey.fill(0);
  }
}
