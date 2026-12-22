import { Platform, requireNativeModule } from "expo-modules-core";

import type { GdotBackgroundSyncNative } from "./types";

export type { BackgroundSyncStatus, ExpiryReapResult, GdotBackgroundSyncNative } from "./types";

let native: GdotBackgroundSyncNative | null = null;
try {
  if (Platform.OS === "android" || Platform.OS === "ios") {
    native = requireNativeModule<GdotBackgroundSyncNative>("GdotBackgroundSync");
  }
} catch {
  native = null;
}

export default native;
