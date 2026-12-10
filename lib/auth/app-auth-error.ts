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
    "This phone needs a fingerprint (or another Strong / Class 3 biometric) to protect your encrypted database. Face unlock alone is not enough on many Xiaomi/MIUI devices. Enroll a fingerprint in system settings, then try again.",
  NOT_ENROLLED:
    "No biometrics are enrolled. Add a fingerprint in your phone settings, then try again.",
  PASSCODE_NOT_SET:
    "Set a device PIN, pattern, or password in system settings before unlocking.",
  PIN_REQUIRED:
    "Enter your app PIN (at least 8 characters). It protects your encrypted database; fingerprint is only an optional shortcut.",
  PIN_INVALID:
    "App PIN must be 8–128 characters (letters, digits, and symbols allowed).",
  USER_CANCEL: "Authentication canceled.",
  LOCKOUT:
    "Too many failed attempts. Wait a moment, or unlock with your device PIN/pattern/password, then try again.",
  AUTH_FAILED: "Authentication failed. Try again with fingerprint or device PIN.",
  KEK_MISSING:
    "Encrypted database key is missing. Sign out and register again on this device.",
  NATIVE_SCRYPT_UNAVAILABLE:
    "Secure PIN unlock needs the native crypto module. Reinstall the app or update to the latest build, then try again.",
  NATIVE_ARGON2_UNAVAILABLE:
    "Secure PIN unlock needs the native crypto module (Argon2). Reinstall the app or update to the latest build, then try again.",
  DEVICE_KEY_GONE:
    "This phone's secure key is gone (the screen lock was changed or removed, or the app data was copied from another phone), so the local chats on this phone cannot be opened. Sign out and set this phone up again with your recovery code or by linking it from another device.",
  PIN_UPGRADE_REQUIRED:
    "Enter your app PIN once to finish a security upgrade. The fingerprint shortcut works again after that.",
  BIOMETRIC_RESET:
    "The fingerprint shortcut was reset (fingerprints changed on this phone). Unlock with your app PIN; you can turn the shortcut on again in Settings.",
  ATTEMPTS_EXHAUSTED:
    "Too many wrong PINs. All Gdot Chat data on this phone has been erased. Set this phone up again with your recovery code or by linking it from another device.",
  DURESS_PIN_INVALID: "The duress PIN must be different from your app PIN.",
  /** Never shown: the lock screen goes straight to the first-launch screen. */
  SILENT_WIPE: "Signed out.",
  UNKNOWN: "Could not authenticate. Try again.",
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
