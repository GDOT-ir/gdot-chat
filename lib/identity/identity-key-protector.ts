/**
 * Hardware wrapping of the libsignal identity private key at rest (Phase 1 step 2).
 *
 * The stored value (still inside SQLCipher) is "GIK" 0x01 || HardwareKeys blob; the plaintext
 * key exists only in memory while the app is unlocked (cache cleared on lock / sign-out). The
 * current TS libsignal needs the raw Curve25519 key in JS, so this protects the key at rest —
 * a copied database (even with its SQLCipher key) is useless without this phone's Secure
 * Enclave / StrongBox / TEE key. Legacy raw 32-byte keys are wrapped on first read.
 *
 * Round 3 decision (3): a key wrapped by the SOFTWARE backend is never silently re-wrapped onto
 * hardware — HardwareKeys.auditSoftwareFallback flags such a phone ("set up again") instead.
 */
import type { PreKey, SignedPreKey } from "@/lib/crypto/types";
import { saveInitialPreKeys, type PreKeyInventory, type ICryptoKeyStore, type InitialPreKeyBatch, type StoredKyberPreKey } from "@/lib/db/crypto-key-store";

import { concatBytes, utf8, zeroize } from "./bytes";
import { HardwareKeys, IDENTITY_WRAP_ALIAS } from "./hardware-keys";

const MAGIC = [0x47, 0x49, 0x4b, 0x01] as const; // "GIK" v1
export const IDENTITY_KEY_AAD = utf8("gdot/idkey/v1");

export class IdentityKeyUnavailableError extends Error {
  constructor(cause: unknown) {
    super(`identity key cannot be unwrapped on this device: ${cause instanceof Error ? cause.message : String(cause)}`);
    this.name = "IdentityKeyUnavailableError";
  }
}

export class IdentityKeyProtector {
  constructor(
    private readonly keys: HardwareKeys,
    private readonly alias: string = IDENTITY_WRAP_ALIAS,
  ) {}

  isProtected(stored: Uint8Array): boolean {
    return stored.length > MAGIC.length && MAGIC.every((m, i) => stored[i] === m);
  }

  async protect(privateKey: Uint8Array): Promise<Uint8Array> {
    return concatBytes(Uint8Array.from(MAGIC), await this.keys.wrap(this.alias, privateKey, IDENTITY_KEY_AAD));
  }

  async reveal(stored: Uint8Array): Promise<Uint8Array> {
    if (!this.isProtected(stored)) throw new IdentityKeyUnavailableError("not a protected identity key");
    try {
      return await this.keys.unwrap(this.alias, stored.slice(MAGIC.length), IDENTITY_KEY_AAD);
    } catch (e) {
      throw new IdentityKeyUnavailableError(e);
    }
  }

  /** Stored blob was made by a weaker backend than the one now available (reported, never fixed silently). */
  needsRewrap(stored: Uint8Array): boolean {
    return this.isProtected(stored) && this.keys.needsRewrap(stored.slice(MAGIC.length));
  }
}

/**
 * ICryptoKeyStore decorator: identity private key wrapped by the hardware key, everything else
 * delegated unchanged (prekeys are short-lived and stay inside SQLCipher as before).
 */
export class HardwareWrappedCryptoKeyStore implements ICryptoKeyStore {
  private cache: Uint8Array | null = null;

  constructor(
    private readonly inner: ICryptoKeyStore,
    private readonly protector: IdentityKeyProtector,
  ) {}

  async getIdentityPrivateKey(): Promise<Uint8Array | null> {
    if (this.cache) return new Uint8Array(this.cache);
    const stored = await this.inner.getIdentityPrivateKey();
    if (!stored || stored.length === 0) return null;
    let priv: Uint8Array;
    if (this.protector.isProtected(stored)) {
      // A software-wrapped blob stays as it is (no grandfathering by silent re-wrap): the
      // software-fallback audit warns the user that this phone must be set up again.
      priv = await this.protector.reveal(stored);
    } else {
      // Legacy plaintext key (pre-Phase-1 install): wrap it now.
      priv = new Uint8Array(stored);
      await this.inner.saveIdentityPrivateKey(await this.protector.protect(priv));
    }
    this.cache = new Uint8Array(priv);
    return priv;
  }

  async saveIdentityPrivateKey(privateKey: Uint8Array): Promise<void> {
    await this.inner.saveIdentityPrivateKey(await this.protector.protect(privateKey));
    this.forgetCachedIdentityKey();
    this.cache = new Uint8Array(privateKey);
  }

  /** Drop the in-memory plaintext copy (app lock, sign-out). */
  forgetCachedIdentityKey(): void {
    zeroize(this.cache);
    this.cache = null;
  }

  async getPreKeyInventory(): Promise<PreKeyInventory | undefined> {
    return this.inner.getPreKeyInventory ? this.inner.getPreKeyInventory() : undefined;
  }

  saveInitialPreKeys(batch: InitialPreKeyBatch): Promise<void> {
    return saveInitialPreKeys(this.inner, batch);
  }
  getSignedPreKey(keyId: number): Promise<SignedPreKey | null> {
    return this.inner.getSignedPreKey(keyId);
  }
  saveSignedPreKey(key: SignedPreKey): Promise<void> {
    return this.inner.saveSignedPreKey(key);
  }
  getOneTimePreKey(keyId: number): Promise<PreKey | null> {
    return this.inner.getOneTimePreKey(keyId);
  }
  saveOneTimePreKeys(keys: PreKey[]): Promise<void> {
    return this.inner.saveOneTimePreKeys(keys);
  }
  removeOneTimePreKey(keyId: number): Promise<void> {
    return this.inner.removeOneTimePreKey(keyId);
  }
  getNextOtkKeyId(): Promise<number> {
    return this.inner.getNextOtkKeyId();
  }
  setNextOtkKeyId(nextId: number): Promise<void> {
    return this.inner.setNextOtkKeyId(nextId);
  }
  getNextSignedPreKeyId(): Promise<number> {
    return this.inner.getNextSignedPreKeyId();
  }
  getKyberPreKey(keyId: number): Promise<StoredKyberPreKey | null> {
    return this.inner.getKyberPreKey ? this.inner.getKyberPreKey(keyId) : Promise.resolve(null);
  }
  saveKyberPreKey(key: StoredKyberPreKey): Promise<void> {
    return this.inner.saveKyberPreKey ? this.inner.saveKyberPreKey(key) : Promise.resolve();
  }
  saveKyberPreKeys(keys: StoredKyberPreKey[]): Promise<void> {
    return this.inner.saveKyberPreKeys ? this.inner.saveKyberPreKeys(keys) : Promise.resolve();
  }
  markKyberPreKeyUsed(keyId: number): Promise<void> {
    return this.inner.markKyberPreKeyUsed ? this.inner.markKyberPreKeyUsed(keyId) : Promise.resolve();
  }
  hasLastResortKyberPreKey(): Promise<boolean> {
    return this.inner.hasLastResortKyberPreKey ? this.inner.hasLastResortKyberPreKey() : Promise.resolve(false);
  }
  getNextKyberPreKeyId(): Promise<number> {
    return this.inner.getNextKyberPreKeyId ? this.inner.getNextKyberPreKeyId() : Promise.resolve(1);
  }
  setNextKyberPreKeyId(nextId: number): Promise<void> {
    return this.inner.setNextKyberPreKeyId ? this.inner.setNextKyberPreKeyId(nextId) : Promise.resolve();
  }

  listOneTimePreKeys(): Promise<PreKey[]> {
    return this.inner.listOneTimePreKeys ? this.inner.listOneTimePreKeys() : Promise.resolve([]);
  }
  listSignedPreKeys(): Promise<SignedPreKey[]> {
    return this.inner.listSignedPreKeys ? this.inner.listSignedPreKeys() : Promise.resolve([]);
  }
  listKyberPreKeys(): Promise<StoredKyberPreKey[]> {
    return this.inner.listKyberPreKeys ? this.inner.listKyberPreKeys() : Promise.resolve([]);
  }
}
