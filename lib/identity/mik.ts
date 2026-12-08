/**
 * Master Identity Key (Phase 1 step 3). Ed25519, never stored: derived on demand from the
 * recovery entropy and the optional passphrase, used, then zeroised.
 *
 *   seed64  = BIP39 seed(24 words, passphrase)       (PBKDF2-HMAC-SHA512, 2048 iterations)
 *   mikSeed = HKDF-SHA256(ikm = seed64, salt = "", info = "gdot/mik/v1", 32)
 */
import { hkdf } from "@noble/hashes/hkdf";
import { sha256 } from "@noble/hashes/sha256";
import { entropyToMnemonic, mnemonicToSeed } from "@scure/bip39";
import { wordlist } from "@scure/bip39/wordlists/english";

import { utf8, zeroize } from "./bytes";
import { RECOVERY_ENTROPY_BYTES, RecoveryCodeError } from "./recovery-code";
import { ed25519PublicFromSeed, signEd25519 } from "./signatures";

export const MIK_HKDF_INFO = "gdot/mik/v1";

export class Mik {
  private seed: Uint8Array | null;
  readonly publicKey: Uint8Array;

  constructor(seed: Uint8Array) {
    this.seed = seed;
    this.publicKey = ed25519PublicFromSeed(seed);
  }

  sign(message: Uint8Array): Uint8Array {
    if (!this.seed) throw new Error("MIK already destroyed");
    return signEd25519(this.seed, message);
  }

  get destroyed(): boolean {
    return this.seed === null;
  }

  destroy(): void {
    zeroize(this.seed);
    this.seed = null;
  }
}

export async function deriveMikSeed(entropy: Uint8Array, passphrase = ""): Promise<Uint8Array> {
  if (entropy.length !== RECOVERY_ENTROPY_BYTES) {
    throw new RecoveryCodeError("BAD_ENTROPY", `entropy must be ${RECOVERY_ENTROPY_BYTES} bytes`);
  }
  // @scure/bip39 NFKD-normalises the mnemonic and the passphrase.
  const seed64 = await mnemonicToSeed(entropyToMnemonic(entropy, wordlist), passphrase);
  const out = hkdf(sha256, seed64, new Uint8Array(0), utf8(MIK_HKDF_INFO), 32);
  zeroize(seed64);
  return out;
}

export async function deriveMik(entropy: Uint8Array, passphrase = ""): Promise<Mik> {
  return new Mik(await deriveMikSeed(entropy, passphrase));
}

/** Derive, run `fn`, always zeroise. */
export async function withMik<T>(entropy: Uint8Array, passphrase: string, fn: (mik: Mik) => Promise<T> | T): Promise<T> {
  const mik = await deriveMik(entropy, passphrase);
  try {
    return await fn(mik);
  } finally {
    mik.destroy();
  }
}
