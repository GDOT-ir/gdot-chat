import { getSignalCryptoProvider } from "./resolve-signal-provider";

/** Ensure the active official SignalCryptoProvider (native Rust libsignal on mobile, Node libsignal in tests) is ready. */
export async function ensureSignalInitialized(): Promise<void> {
  getSignalCryptoProvider();
}
