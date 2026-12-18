/**
 * JS surface of the native pinning module. `null` when it is not linked (web, Expo Go, unit tests,
 * a dev client built before Round 4) — callers then refuse pinned profiles instead of silently
 * using the OS trust list.
 */
import { Platform, requireNativeModule } from "expo-modules-core";

import type { GdotTlsPinningNative } from "./types";

export type { GdotTlsPinningNative, NativePinEntry, NativePinFailure, NativeProbeCert, NativeProbeResult } from "./types";

let native: GdotTlsPinningNative | null = null;
try {
  if (Platform.OS === "ios" || Platform.OS === "android") {
    native = requireNativeModule<GdotTlsPinningNative>("GdotTlsPinning");
  }
} catch {
  native = null;
}

export default native;
