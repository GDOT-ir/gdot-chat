/**
 * User Signing Key (Phase 1 step 3): random Ed25519, kept on devices, certified by the MIK.
 * The cert is the one checked by verifyUskCert: Ed25519_MIK("gdot/usk/v1"||accountId||uskPub).
 */
import { randomBytes } from "@noble/hashes/utils";

import { uskCertMessage } from "./hash";
import type { Mik } from "./mik";
import { ed25519PublicFromSeed, verifyEd25519 } from "./signatures";

export type Usk = { seed: Uint8Array; publicKey: Uint8Array };

export function generateUsk(): Usk {
  const seed = randomBytes(32);
  return { seed, publicKey: ed25519PublicFromSeed(seed) };
}

export function certifyUsk(mik: Mik, accountId: string, uskPublic: Uint8Array): Uint8Array {
  return mik.sign(uskCertMessage(accountId, uskPublic));
}

export function checkUskCert(mikPublic: Uint8Array, accountId: string, uskPublic: Uint8Array, sig: Uint8Array): boolean {
  return verifyEd25519(mikPublic, uskCertMessage(accountId, uskPublic), sig);
}
