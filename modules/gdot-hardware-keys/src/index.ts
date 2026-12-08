/**
 * JS surface of the native module. All bytes cross the bridge as base64.
 *
 * Signing keys: P-256, non-exportable, SHA-256 ECDSA, signatures returned as 64-byte r||s.
 * Wrap keys: iOS — Secure Enclave P-256 key-agreement key (ECIES: ephemeral ECDH + HKDF-SHA256
 * + AES-256-GCM); Android — AES-256-GCM key in the Keystore. Both bind `aad`.
 * Levels: "SE" | "STRONGBOX" | "TEE" | "SOFTWARE" (keychain/keystore without secure hardware).
 *
 * `null` when the native module is not linked (web, Expo Go, unit tests).
 */
import { Platform, requireNativeModule } from "expo-modules-core";

import type { GdotHardwareKeysNative } from "./types";

export type { GdotHardwareKeysNative, NativeHwLevel } from "./types";

let native: GdotHardwareKeysNative | null = null;
try {
  if (Platform.OS === "ios" || Platform.OS === "android") {
    native = requireNativeModule<GdotHardwareKeysNative>("GdotHardwareKeys");
  }
} catch {
  native = null;
}

export default native;
