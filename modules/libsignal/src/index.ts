/**
 * Legacy module shim — delegates to the official native Rust libsignal engine
 * (modules/gdot-libsignal + lib/crypto/libsignal-engine.ts).
 */

export { LibSignalEngine, LibSignalEngine as SignalEngine } from "../../../lib/crypto/libsignal-engine";
export { ensureSignalInitialized } from "../../../lib/crypto/init-signal";
