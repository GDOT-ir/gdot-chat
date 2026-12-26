import { sha256 } from "@noble/hashes/sha2.js";
import { ed25519PublicFromSeed, signEd25519 } from "@/lib/identity/signatures";

export interface TestEd25519Keypair {
  seed: Uint8Array;
  publicKey: Uint8Array;
  sign: (message: Uint8Array) => Uint8Array;
}

/** Deterministic Ed25519 keypair for tests (SEC-83), replacing dummy 64-byte arrays. */
export function createTestEd25519Signer(label: string): TestEd25519Keypair {
  const seed = sha256(new TextEncoder().encode(label));
  const publicKey = ed25519PublicFromSeed(seed);
  return {
    seed,
    publicKey,
    sign: (message: Uint8Array) => signEd25519(seed, message),
  };
}

/** Signs arbitrary bytes with a deterministic labeled Ed25519 test key (SEC-83). */
export function signTestBytes(label: string, message: Uint8Array): Uint8Array {
  return createTestEd25519Signer(label).sign(message);
}
