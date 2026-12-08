/**
 * Software key backend: P-256 signing keys and AES-256-GCM wrap keys kept in the OS secure
 * storage (expo-secure-store → Keychain / Keystore-encrypted prefs, this device only).
 * Used when the native module is unavailable and in tests. Keys are reported as "SOFTWARE".
 *
 * wrap blob = 0x03 || nonce(12) || ciphertext || tag(16)
 */
import { gcm } from "@noble/ciphers/aes.js";
import { p256 } from "@noble/curves/nist.js";

import { bytesToHex, concatBytes, hexToBytes, zeroize } from "./bytes";
import type { KeyBackend } from "./hardware-keys";
import { HardwareKeyError } from "./hardware-keys";
import { p256PublicFromPrivate, signP256Software } from "./signatures";
import type { HwLevel } from "./types";

export interface SecretStorage {
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<void>;
  deleteItem(key: string): Promise<void>;
}

export class MemorySecretStorage implements SecretStorage {
  readonly map = new Map<string, string>();
  async getItem(k: string) {
    return this.map.get(k) ?? null;
  }
  async setItem(k: string, v: string) {
    this.map.set(k, v);
  }
  async deleteItem(k: string) {
    this.map.delete(k);
  }
}

type Stored = { kind: "sign" | "wrap"; key: string };

const PREFIX = "gdot.swkeys.";
const WRAP_VERSION = 0x03;

export class SoftwareKeyBackend implements KeyBackend {
  readonly kind = "software" as const;

  constructor(private readonly storage: SecretStorage) {}

  private storageKey(alias: string): string {
    if (!/^[A-Za-z0-9._-]+$/.test(alias)) throw new HardwareKeyError("BACKEND_FAILED", `bad alias ${alias}`);
    return PREFIX + alias;
  }

  private async load(alias: string): Promise<Stored | null> {
    const raw = await this.storage.getItem(this.storageKey(alias));
    return raw ? (JSON.parse(raw) as Stored) : null;
  }

  private async need(alias: string, kind: Stored["kind"]): Promise<Uint8Array> {
    const s = await this.load(alias);
    if (!s || s.kind !== kind) throw new HardwareKeyError("KEY_NOT_FOUND", `${kind}:${alias}`);
    return hexToBytes(s.key);
  }

  private async create(alias: string, kind: Stored["kind"], key: Uint8Array): Promise<void> {
    if (await this.load(alias)) throw new HardwareKeyError("KEY_EXISTS", alias);
    await this.storage.setItem(this.storageKey(alias), JSON.stringify({ kind, key: bytesToHex(key) } satisfies Stored));
  }

  async bestAvailableLevel(): Promise<HwLevel> {
    return "SOFTWARE";
  }

  async generateSigningKey(alias: string) {
    const priv = p256.utils.randomPrivateKey();
    try {
      await this.create(alias, "sign", priv);
      return { publicKey: p256PublicFromPrivate(priv), level: "SOFTWARE" as const };
    } finally {
      zeroize(priv);
    }
  }

  async getSigningPublicKey(alias: string) {
    const s = await this.load(alias);
    if (!s || s.kind !== "sign") return null;
    const priv = hexToBytes(s.key);
    try {
      return p256PublicFromPrivate(priv);
    } finally {
      zeroize(priv);
    }
  }

  async sign(alias: string, data: Uint8Array) {
    const priv = await this.need(alias, "sign");
    try {
      return signP256Software(priv, data);
    } finally {
      zeroize(priv);
    }
  }

  async generateWrapKey(alias: string): Promise<HwLevel> {
    const k = crypto.getRandomValues(new Uint8Array(32));
    try {
      await this.create(alias, "wrap", k);
    } finally {
      zeroize(k);
    }
    return "SOFTWARE";
  }

  async wrap(alias: string, plaintext: Uint8Array, aad: Uint8Array) {
    const k = await this.need(alias, "wrap");
    try {
      const nonce = crypto.getRandomValues(new Uint8Array(12));
      return concatBytes(Uint8Array.of(WRAP_VERSION), nonce, gcm(k, nonce, aad).encrypt(plaintext));
    } finally {
      zeroize(k);
    }
  }

  async unwrap(alias: string, blob: Uint8Array, aad: Uint8Array) {
    if (blob.length <= 1 + 12 + 16 || blob[0] !== WRAP_VERSION) throw new HardwareKeyError("BAD_BLOB", "software blob");
    const k = await this.need(alias, "wrap");
    try {
      return gcm(k, blob.slice(1, 13), aad).decrypt(blob.slice(13));
    } catch {
      throw new HardwareKeyError("UNWRAP_FAILED", "authentication failed");
    } finally {
      zeroize(k);
    }
  }

  async hasKey(alias: string) {
    return (await this.load(alias)) !== null;
  }

  async securityLevel(alias: string): Promise<HwLevel | null> {
    return (await this.load(alias)) ? "SOFTWARE" : null;
  }

  async deleteKey(alias: string) {
    await this.storage.deleteItem(this.storageKey(alias));
  }
}
