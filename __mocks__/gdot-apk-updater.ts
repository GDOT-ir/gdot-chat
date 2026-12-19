import type { GdotApkUpdaterNative } from "../modules/gdot-apk-updater/src/types";

const mock: GdotApkUpdaterNative = {
  isSupported: () => true,
  getSupportedAbis: () => ["arm64-v8a", "armeabi-v7a"],
  getInstalledVersionCode: () => 1,
  canRequestPackageInstalls: () => true,
  openUnknownAppSourcesSettings: async () => true,
  downloadAndVerifyApk: async (_url, versionCode, expectedSha256Hex, expectedSizeBytes) => ({
    localPath: `/cache/updates/gdot-update-${versionCode}.apk`,
    sha256Hex: expectedSha256Hex,
    sizeBytes: expectedSizeBytes,
  }),
  installApk: async () => true,
  clearCachedUpdates: async () => 0,
};

export default mock;

