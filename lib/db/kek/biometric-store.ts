import type { NativeKeyVaultBridge } from "gdot-hardware-keys";

import { AppAuthError } from "@/lib/auth/app-auth-error";
import { withBiometricPromptSuppression } from "@/lib/session/app-lock-store";
import {
  assertStrongBiometricForSecureStore,
  mapSecureStoreAuthError,
} from "@/lib/auth/biometric-capability";
import {
  SECURE_STORE_KEK_BIO_FORMAT_KEY,
  SECURE_STORE_KEK_KEY,
  SECURE_STORE_KEK_PRESENT_KEY,
} from "../constants";
import { bytesToHex } from "../sql-utils";
import { readStoredLockMode, writeStoredLockMode } from "./envelope-store";
import { secureDelete, secureGet, secureSet } from "./secure-storage";
import {
  AUTH_PROMPT,
  BIO_FORMAT_BYTES,
  BIO_FORMAT_LEGACY,
  BIO_PREFIX,
  BIO_SECRET_ALIAS,
  STORED_LEGACY_BIOMETRIC,
  STORED_PIN,
  STORED_PIN_BIOMETRIC,
  type BiometricByteStore,
} from "./types";

export class KekBiometricStore {
  constructor(
    private readonly bioByteStore: BiometricByteStore | null,
    private readonly nativeVault: NativeKeyVaultBridge | null,
  ) {}

  async writeVaultBiometricCopy(vaultHandle: string): Promise<void> {
    if (!this.nativeVault) throw new AppAuthError("PIN_REQUIRED");
    await assertStrongBiometricForSecureStore();
    try {
      const vault = this.nativeVault;
      await withBiometricPromptSuppression(() => vault.saveVaultBiometricSecret(vaultHandle, BIO_SECRET_ALIAS, AUTH_PROMPT));
    } catch (error) {
      throw mapSecureStoreAuthError(error);
    }
    await secureDelete(SECURE_STORE_KEK_KEY).catch(() => undefined);
    await secureSet(SECURE_STORE_KEK_PRESENT_KEY, "1");
    await secureSet(SECURE_STORE_KEK_BIO_FORMAT_KEY, BIO_FORMAT_BYTES);
  }

  async renewVaultBiometricCopy(vaultHandle: string): Promise<boolean> {
    const mode = await readStoredLockMode();
    if (mode !== STORED_PIN_BIOMETRIC && mode !== STORED_LEGACY_BIOMETRIC) return false;
    try {
      await this.writeVaultBiometricCopy(vaultHandle);
      await writeStoredLockMode(STORED_PIN_BIOMETRIC);
      return true;
    } catch {
      await this.fallBackToPinOnly();
      return false;
    }
  }

  /** Store P behind a Strong biometric (single prompt on write; raw bytes via gdot-hardware-keys when linked). */
  async writeBiometricCopy(pinKey: Uint8Array): Promise<void> {
    await assertStrongBiometricForSecureStore();
    if (this.bioByteStore) {
      const copy = Uint8Array.from(pinKey);
      try {
        const byteStore = this.bioByteStore;
        await withBiometricPromptSuppression(() => byteStore.saveBiometricSecret(BIO_SECRET_ALIAS, copy, AUTH_PROMPT));
      } catch (error) {
        throw mapSecureStoreAuthError(error);
      } finally {
        copy.fill(0);
      }
      await secureDelete(SECURE_STORE_KEK_KEY).catch(() => undefined);
      await secureSet(SECURE_STORE_KEK_PRESENT_KEY, "1");
      await secureSet(SECURE_STORE_KEK_BIO_FORMAT_KEY, BIO_FORMAT_BYTES);
      return;
    }
    try {
      await withBiometricPromptSuppression(() =>
        secureSet(SECURE_STORE_KEK_KEY, BIO_PREFIX + bytesToHex(pinKey), {
          requireAuthentication: true,
          authenticationPrompt: AUTH_PROMPT,
        }),
      );
    } catch (error) {
      throw mapSecureStoreAuthError(error);
    }
    await secureSet(SECURE_STORE_KEK_PRESENT_KEY, "1");
    await secureSet(SECURE_STORE_KEK_BIO_FORMAT_KEY, BIO_FORMAT_LEGACY);
  }

  async dropBiometricCopy(): Promise<void> {
    await this.bioByteStore?.deleteBiometricSecret(BIO_SECRET_ALIAS).catch(() => undefined);
    await secureDelete(SECURE_STORE_KEK_KEY);
    await secureDelete(SECURE_STORE_KEK_PRESENT_KEY);
    await secureDelete(SECURE_STORE_KEK_BIO_FORMAT_KEY);
  }

  /** Shortcut off, PIN only (fingerprint copy unusable or could not be renewed). */
  async fallBackToPinOnly(): Promise<void> {
    await this.dropBiometricCopy();
    await writeStoredLockMode(STORED_PIN);
  }

  /** P changed (PIN change, KDF upgrade, legacy copy of K): renew the fingerprint copy if it is on. */
  async renewBiometricCopy(pinKey: Uint8Array): Promise<boolean> {
    const mode = await readStoredLockMode();
    if (mode !== STORED_PIN_BIOMETRIC && mode !== STORED_LEGACY_BIOMETRIC) return false;
    try {
      await this.writeBiometricCopy(pinKey);
      await writeStoredLockMode(STORED_PIN_BIOMETRIC);
      return true;
    } catch {
      await this.fallBackToPinOnly();
      return false;
    }
  }

  async hasCurrentBiometricCopy(): Promise<boolean> {
    const fmt = await secureGet(SECURE_STORE_KEK_BIO_FORMAT_KEY);
    return fmt === BIO_FORMAT_BYTES || fmt === BIO_FORMAT_LEGACY;
  }

  async readBiometricFormat(): Promise<string | null> {
    return secureGet(SECURE_STORE_KEK_BIO_FORMAT_KEY);
  }

  async readLegacyBiometricSecret(): Promise<string | null> {
    return withBiometricPromptSuppression(() =>
      secureGet(SECURE_STORE_KEK_KEY, {
        requireAuthentication: true,
        authenticationPrompt: AUTH_PROMPT,
      }),
    );
  }
}
