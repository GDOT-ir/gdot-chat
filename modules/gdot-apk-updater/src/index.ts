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

/**
 * Returns Android's Build.SUPPORTED_ABIS in device preference order, or [] on non-Android/web.
 */
export function getSupportedAbis(): string[] {
  if (Platform.OS !== "android" || !native || typeof native.getSupportedAbis !== "function") {
    return [];
  }
  try {
    const abis = native.getSupportedAbis();
    return Array.isArray(abis) ? abis.filter((a): a is string => typeof a === "string" && a.length > 0) : [];
  } catch {
    return [];
  }
}

export default native;
