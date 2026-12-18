import libsignal, {
  setWebCrypto,
  type Curve,
} from "@privacyresearch/libsignal-protocol-typescript";

let legacyCurve: Curve | null = null;

/** Test-only legacy Curve25519 helper (used for deterministic seed-based vector generation). */
export async function getLegacySignalCurve(): Promise<Curve> {
  if (legacyCurve) return legacyCurve;
  if (typeof globalThis.crypto?.subtle?.importKey === "function") {
    setWebCrypto(globalThis.crypto);
  }
  legacyCurve = (await libsignal()).Curve;
  return legacyCurve;
}
