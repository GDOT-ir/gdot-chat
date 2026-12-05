import libsignal, {
  setWebCrypto,
  type Curve,
} from "@privacyresearch/libsignal-protocol-typescript";

let initialized = false;
let curve: Curve | null = null;

/** Load curve/crypto primitives once (required before KeyHelper / SessionCipher). */
export async function ensureSignalInitialized(): Promise<void> {
  if (initialized) return;
  // libsignal captures globalThis.crypto at module load. Re-bind after our
  // polyfill so SessionCipher uses quick-crypto subtle (or Node webcrypto in
  // tests) even if the module was evaluated before subtle was attached.
  if (typeof globalThis.crypto?.subtle?.importKey === "function") {
    setWebCrypto(globalThis.crypto);
  }
  const loaded = await libsignal();
  curve = loaded.Curve;
  initialized = true;
}

/**
 * Curve25519 primitives (key pairs + XEdDSA signatures) from libsignal.
 * Used by Sender Keys v2 for per-sender-key signing.
 */
export async function getSignalCurve(): Promise<Curve> {
  await ensureSignalInitialized();
  if (!curve) {
    curve = (await libsignal()).Curve;
  }
  return curve;
}
