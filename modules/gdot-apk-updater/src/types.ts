export type ApkDownloadResult = {
  localPath: string;
  sha256Hex: string;
  sizeBytes: number;
};

export interface GdotApkUpdaterNative {
  /** Whether this platform supports self-hosted APK installation (true on Android, false on iOS). */
  isSupported(): boolean;
  /** Currently installed Android versionCode (0 on unsupported platforms). */
  getInstalledVersionCode(): number;
  /** Ordered list of Android Build.SUPPORTED_ABIS (empty on non-Android/web). */
  getSupportedAbis(): string[];
  /** Whether Android's "Install unknown apps" permission is granted for this package. */
  canRequestPackageInstalls(): boolean;
  /** Open Android Settings to grant "Install unknown apps" for this package. */
  openUnknownAppSourcesSettings(): Promise<boolean>;
  /**
   * Stream-download an APK to cacheDir/updates/ over OkHttp (using Round 4 PinnedOkHttp),
   * compute SHA-256 incrementally, and delete immediately if size or digest mismatches.
   */
  downloadAndVerifyApk(
    url: string,
    versionCode: number,
    expectedSha256Hex: string,
    expectedSizeBytes: number,
  ): Promise<ApkDownloadResult>;
  /** Hand off a verified APK inside cacheDir/updates/ to Android's package installer via FileProvider. */
  installApk(localPath: string, expectedSha256Hex: string): Promise<boolean>;
  /** Delete all cached update APKs in cacheDir/updates/ (used on cleanup and duress wipe). */
  clearCachedUpdates(): Promise<number>;
}
