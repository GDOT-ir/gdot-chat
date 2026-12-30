/**
 * Registration / sign-in wired to the app services (shared by the auth screens). The logic lives
 * in registration.ts; this only picks the app's stores, keys and APIs.
 */
import type { AppAuthErrorCode } from "@/lib/auth/app-auth-error";
import { AppAuthError } from "@/lib/auth/app-auth-error";
import { recoverOnThisPhone, registerUser, signInOnThisPhone } from "@/lib/auth/registration";
import type { RegistrationStageListener } from "@/lib/auth/registration-progress";
import { LOGIN_ORIGIN } from "@/lib/config";
import type { SignalKeyGenerator } from "@/lib/identity/account-setup";
import type { AppServices } from "@/lib/services/app-services";
import { USERNAME_RULE_MESSAGE } from "./username";

/** Fallback only; screens use defaultDeviceName() (the phone model). */
export const DEFAULT_DEVICE_NAME = "Mobile";
/** Server limit (UsernameRules.MaxLength). */
export { MAX_USERNAME_LENGTH } from "./username";

export function registerWithServices(
  services: AppServices,
  p: { username: string; deviceName: string; recoveryEntropy: Uint8Array; appPin?: string; enableBiometric?: boolean; onStage?: RegistrationStageListener; signal?: AbortSignal },
) {
  return registerUser({
    signal: p.signal,
    username: p.username,
    recoveryEntropy: p.recoveryEntropy,
    deviceName: p.deviceName,
    authApi: services.authApi,
    accountsApi: services.accountsApi,
    crypto: services.crypto as unknown as SignalKeyGenerator,
    hardwareKeys: services.hardwareKeys,
    authStore: services.authStore,
    kekManager: services.kekManager,
    db: services.db,
    identityStore: services.identityStore,
    cryptoKeyStore: services.cryptoKeyStore,
    ownIdentityStore: services.ownIdentityStore,
    deviceListStore: services.deviceListStore,
    loginOrigin: LOGIN_ORIGIN,
    appPin: p.appPin,
    enableBiometric: p.enableBiometric,
    onStage: p.onStage,
  });
}

/** Step 10: recover the account on this phone with the recovery code (+ passphrase). */
export function recoverWithServices(
  services: AppServices,
  p: { recoveryEntropy: Uint8Array; passphrase?: string; deviceName: string; appPin?: string; enableBiometric?: boolean; onStage?: RegistrationStageListener },
) {
  return recoverOnThisPhone({
    recoveryEntropy: p.recoveryEntropy,
    passphrase: p.passphrase,
    deviceName: p.deviceName,
    authApi: services.authApi,
    accountsApi: services.accountsApi,
    crypto: services.crypto as unknown as SignalKeyGenerator,
    hardwareKeys: services.hardwareKeys,
    authStore: services.authStore,
    kekManager: services.kekManager,
    db: services.db,
    identityStore: services.identityStore,
    cryptoKeyStore: services.cryptoKeyStore,
    ownIdentityStore: services.ownIdentityStore,
    deviceListStore: services.deviceListStore,
    loginOrigin: LOGIN_ORIGIN,
    appPin: p.appPin,
    enableBiometric: p.enableBiometric,
    onStage: p.onStage,
  });
}

export function signInWithServices(services: AppServices, appPin?: string) {
  return signInOnThisPhone({
    authApi: services.authApi,
    hardwareKeys: services.hardwareKeys,
    authStore: services.authStore,
    kekManager: services.kekManager,
    db: services.db,
    identityStore: services.identityStore,
    cryptoKeyStore: services.cryptoKeyStore,
    ownIdentityStore: services.ownIdentityStore,
    deviceListStore: services.deviceListStore,
    loginOrigin: LOGIN_ORIGIN,
    appPin,
  });
}

export function authErrorCode(error: unknown): AppAuthErrorCode | string | null {
  if (error instanceof AppAuthError) return error.code;
  if (error && typeof error === "object" && "code" in error) return String((error as { code: unknown }).code);
  return null;
}

/** KEK / biometric outcomes that mean "ask for an app PIN instead". */
export function needsAppPin(error: unknown): boolean {
  const code = authErrorCode(error);
  return code === "PIN_REQUIRED" || code === "NOT_ENROLLED" || code === "STRONG_BIOMETRIC_REQUIRED";
}

/** Human message for a failed registration (username taken etc.). */
export function registrationErrorMessage(e: unknown): string {
  const status = (e as { status?: unknown })?.status;
  if (status === 409) return "That username is taken. Choose another one — your recovery code stays the same.";
  if (status === 400) return `The server rejected the account. ${USERNAME_RULE_MESSAGE}`;
  if (status === 404) return "This server does not support the new account system yet.";
  return e instanceof Error ? e.message : "Unknown error";
}
