import { t } from "@/lib/i18n";
export type AppAuthErrorCode =
  | "STRONG_BIOMETRIC_REQUIRED"
  | "NOT_ENROLLED"
  | "PASSCODE_NOT_SET"
  | "PIN_REQUIRED"
  | "PIN_INVALID"
  | "USER_CANCEL"
  | "LOCKOUT"
  | "AUTH_FAILED"
  | "KEK_MISSING"
  | "NATIVE_SCRYPT_UNAVAILABLE"
  | "NATIVE_ARGON2_UNAVAILABLE"
  | "DEVICE_KEY_GONE"
  | "PIN_UPGRADE_REQUIRED"
  | "BIOMETRIC_RESET"
  | "ATTEMPTS_EXHAUSTED"
  | "DURESS_PIN_INVALID"
  | "SILENT_WIPE"
  | "UNKNOWN";

const MESSAGES: Record<AppAuthErrorCode, string> = {
  STRONG_BIOMETRIC_REQUIRED:
    t("authErrors.strongBiometric"),
  NOT_ENROLLED:
    t("authErrors.notEnrolled"),
  PASSCODE_NOT_SET:
    t("authErrors.passcodeNotSet"),
  PIN_REQUIRED:
    t("authErrors.pinRequired"),
  PIN_INVALID:
    t("authErrors.pinInvalid"),
  USER_CANCEL: t("authErrors.userCancel"),
  LOCKOUT:
    t("authErrors.lockout"),
  AUTH_FAILED: t("authErrors.authFailed"),
  KEK_MISSING:
    "Encrypted database key is missing. Sign out and register again on this device.",
  NATIVE_SCRYPT_UNAVAILABLE:
    t("authErrors.nativeUnavailable"),
  NATIVE_ARGON2_UNAVAILABLE:
    t("authErrors.nativeUnavailable"),
  DEVICE_KEY_GONE:
    t("authErrors.deviceKeyGone"),
  PIN_UPGRADE_REQUIRED:
    t("authErrors.pinUpgrade"),
  BIOMETRIC_RESET:
    t("authErrors.biometricReset"),
  ATTEMPTS_EXHAUSTED:
    t("authErrors.attemptsExhausted"),
  DURESS_PIN_INVALID: t("authErrors.duressInvalid"),
  /** Never shown: the lock screen goes straight to the first-launch screen. */
  SILENT_WIPE: "Signed out.",
  UNKNOWN: t("authErrors.unknown"),
};

export class AppAuthError extends Error {
  constructor(
    public readonly code: AppAuthErrorCode,
    message?: string,
    /** Optional machine detail (e.g. the hardware key error code behind DEVICE_KEY_GONE). */
    public readonly detail?: string,
  ) {
    super(message ?? MESSAGES[code]);
    this.name = "AppAuthError";
  }
}

export function messageForAppAuthCode(code: AppAuthErrorCode): string {
  return MESSAGES[code];
}

export function isUserCancelAuth(error: unknown): boolean {
  return error instanceof AppAuthError && error.code === "USER_CANCEL";
}
