import { getGdotLibSignalNativeModule } from "../../modules/gdot-libsignal/src";
import type { SignalCryptoProvider } from "./signal-crypto-provider";
import { NativeLibSignalProvider } from "./providers/native-libsignal-provider";

let cachedProvider: SignalCryptoProvider | null = null;
let testOverride: SignalCryptoProvider | null = null;

/**
 * React Native (Android/iOS) provider resolution — uses official native Rust libsignal.
 */
export function getSignalCryptoProvider(): SignalCryptoProvider {
  if (testOverride) return testOverride;
  if (cachedProvider) return cachedProvider;
  const nativeMod = getGdotLibSignalNativeModule();
  if (!nativeMod) {
    throw new Error("GdotLibSignal native module is not available on this device");
  }
  cachedProvider = new NativeLibSignalProvider(nativeMod);
  return cachedProvider;
}

export function setSignalCryptoProviderForTests(provider: SignalCryptoProvider | null): void {
  testOverride = provider;
  if (!provider) cachedProvider = null;
}
