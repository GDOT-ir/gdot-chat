import { Platform, requireNativeModule } from "expo-modules-core";

import type { GdotApkUpdaterNative } from "./types";

export type { ApkDownloadResult, GdotApkUpdaterNative } from "./types";

let native: GdotApkUpdaterNative | null = null;
try {
  if (Platform.OS === "android" || Platform.OS === "ios") {
    native = requireNativeModule<GdotApkUpdaterNative>("GdotApkUpdater");
  }
} catch {
  native = null;
}

export default native;
