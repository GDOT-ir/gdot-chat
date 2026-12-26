/** Types of the native bridge (kept dependency-free so tests can import them). */
export type NativeHwLevel = "SE" | "STRONGBOX" | "TEE" | "SOFTWARE";

export type NativeVaultResult =
  | {
      status: "ok";
      vaultHandle: string;
      envelopeJson?: string | null;
      usesArgon2?: boolean;
      needsKdfUpgrade?: boolean;
      backend?: "native";
      duressMatched?: boolean;
    }
  | { status: "duress" }
  | { status: "wrong_pin" }
  | { status: "device_key_gone"; detail?: string }
  | { status: "unsupported_backend" }
  | { status: "duress_pin_invalid" }
  | { status: "biometric_missing" }
  | { status: "pin_invalid"; message?: string }
  | { status: "corrupt"; message?: string }
  | { status: "vault_missing"; message?: string };

export type NativeKeyVaultBridge = {
  sealNewEnvelope(pinBytes: Uint8Array): Promise<NativeVaultResult>;
  unlockWithPin(pinBytes: Uint8Array, envelopeJson: string, duressJson: string | null): Promise<NativeVaultResult>;
  unlockWithLegacyPinKey(pinKeyBytes: Uint8Array, envelopeJson: string): Promise<NativeVaultResult>;
  rewrapEnvelope(
    vaultHandle: string,
    newPinBytes: Uint8Array,
    envelopeJson: string,
    keepPinKdf: boolean,
    duressJson: string | null,
  ): Promise<NativeVaultResult>;
  sealDuressRecord(vaultHandle: string, duressPinBytes: Uint8Array, envelopeJson: string): Promise<NativeVaultResult>;
  saveVaultBiometricSecret(vaultHandle: string, alias: string, promptTitle: string): Promise<void>;
  unlockWithBiometric(alias: string, promptTitle: string, envelopeJson: string): Promise<NativeVaultResult>;
  sealAuthTokens(vaultHandle: string, plaintextJson: string): Promise<string>;
  unsealAuthTokens(vaultHandle: string, sealedJson: string): Promise<string | null>;
  releaseVault(vaultHandle: string): void;
  clearAllVaults(): void;
};

export type GdotHardwareKeysNative = {
  /** Best level a new key can get on this device (no key is created). */
  bestAvailableLevel(): Promise<NativeHwLevel>;
  generateSigningKey(alias: string): Promise<{ publicKey: string; level: NativeHwLevel }>;
  getSigningPublicKey(alias: string): Promise<string | null>;
  sign(alias: string, dataBase64: string): Promise<string>;
  generateWrapKey(alias: string): Promise<NativeHwLevel>;
  wrap(alias: string, plaintextBase64: string, aadBase64: string): Promise<string>;
  unwrap(alias: string, blobBase64: string, aadBase64: string): Promise<string>;
  hasKey(alias: string): Promise<boolean>;
  securityLevel(alias: string): Promise<NativeHwLevel | null>;
  deleteKey(alias: string): Promise<void>;
  /**
   * Controls screen-capture protection while sensitive content is visible.
   * - Android: toggles `FLAG_SECURE` on the current window, blocking screenshots, screen recording, and the recents preview.
   * - iOS: `ScreenCaptureProtector` covers the key window with an opaque privacy overlay while `UIScreen.main.isCaptured`
   *   (recording/mirroring), hosts the window layer inside a secure `UITextField` canvas sublayer while blocked to blank
   *   sensitive views, and emits `onScreenshotTaken` on `UIApplication.userDidTakeScreenshotNotification`.
   *   iOS does not allow apps to prevent a screenshot from being taken.
   */
  setScreenCaptureBlocked(blocked: boolean): Promise<void>;
  /**
   * Phase 2 round 3 (SEC-23): monotonic ms since boot that include deep sleep and ignore clock
   * changes (Android elapsedRealtime, iOS mach_continuous_time), plus an id of this boot.
   * Optional: absent on builds made before round 3.
   */
  monotonicClock?(): { elapsedMs: number; bootId: string };
  /**
   * SEC-09 Phase 2: store/read raw secret bytes behind a Strong biometric prompt without
   * encoding them as a JS hex string (Android Keystore + BiometricPrompt, iOS Keychain
   * biometryCurrentSet). Native buffers are zeroed immediately after use.
   */
  saveBiometricSecret?(alias: string, secret: Uint8Array, promptTitle: string): Promise<void>;
  readBiometricSecret?(alias: string, promptTitle: string): Promise<Uint8Array | null>;
  hasBiometricSecret?(alias: string): Promise<boolean>;
  deleteBiometricSecret?(alias: string): Promise<void>;
} & Partial<NativeKeyVaultBridge>;
