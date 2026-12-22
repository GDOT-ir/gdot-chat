/** Types of the native bridge (kept dependency-free so tests can import them). */
export type NativeHwLevel = "SE" | "STRONGBOX" | "TEE" | "SOFTWARE";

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
  /** Android: toggles FLAG_SECURE on the current window (no screenshots / recents preview). iOS: no-op. */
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
};
