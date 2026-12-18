import { getGdotLibSignalNativeModule } from "../../modules/gdot-libsignal/src";
import type { SignalCryptoProvider } from "./signal-crypto-provider";
import { NativeLibSignalProvider } from "./providers/native-libsignal-provider";
import { NodeLibSignalProvider } from "./providers/node-libsignal-provider";

let cachedProvider: SignalCryptoProvider | null = null;
let testOverride: SignalCryptoProvider | null = null;

/**
 * Node / Vitest / server-e2e provider resolution.
 * On Android/iOS, Metro resolves resolve-signal-provider.native.ts instead.
 */
export function getSignalCryptoProvider(): SignalCryptoProvider {
  if (testOverride) return testOverride;
  if (cachedProvider) return cachedProvider;
  const nativeMod = getGdotLibSignalNativeModule();
  cachedProvider = nativeMod
    ? new NativeLibSignalProvider(nativeMod)
    : new NodeLibSignalProvider();
  return cachedProvider;
}

export function setSignalCryptoProviderForTests(provider: SignalCryptoProvider | null): void {
  testOverride = provider;
  if (!provider) cachedProvider = null;
}
