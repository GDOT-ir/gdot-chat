/**
 * Web build of fast-crypto: pure @noble backend with zero Nitro imports.
 * Same exports as fast-crypto.ts.
 */
import { gcm } from "@noble/ciphers/aes.js";
import { hkdf } from "@noble/hashes/hkdf.js";
import { hmac } from "@noble/hashes/hmac.js";
import { sha256 } from "@noble/hashes/sha2.js";

export const AES_256_GCM_KEY_BYTES = 32;
export const AES_256_GCM_NONCE_BYTES = 12;
export const AES_256_GCM_TAG_BYTES = 16;

export interface IncrementalSha256 {
  update(data: Uint8Array): void;
  digest(): Uint8Array;
}

export interface FastCryptoBackend {
  readonly name: "native" | "noble" | "custom";
  aes256GcmEncrypt(
    key: Uint8Array,
    nonce: Uint8Array,
    plaintext: Uint8Array,
    aad?: Uint8Array,
  ): Uint8Array;
  aes256GcmDecrypt(
    key: Uint8Array,
    nonce: Uint8Array,
    ciphertextWithTag: Uint8Array,
    aad?: Uint8Array,
  ): Uint8Array;
  sha256(data: Uint8Array): Uint8Array;
  createSha256(): IncrementalSha256;
  hmacSha256(key: Uint8Array, data: Uint8Array): Uint8Array;
  hkdfSha256(
    ikm: Uint8Array,
    salt: Uint8Array,
    info: Uint8Array,
    length: number,
  ): Uint8Array;
}

function assertAesGcmKeyAndNonce(key: Uint8Array, nonce: Uint8Array): void {
  if (key.length !== AES_256_GCM_KEY_BYTES) {
    throw new Error("AES-256-GCM key must be 32 bytes");
  }
  if (nonce.length !== AES_256_GCM_NONCE_BYTES) {
    throw new Error("AES-256-GCM nonce must be 12 bytes");
  }
}

export function createNobleFastCryptoBackend(): FastCryptoBackend {
  return {
    name: "noble",
    aes256GcmEncrypt(key, nonce, plaintext, aad) {
      assertAesGcmKeyAndNonce(key, nonce);
      const cipher =
        aad && aad.length > 0 ? gcm(key, nonce, aad) : gcm(key, nonce);
      return cipher.encrypt(plaintext);
    },
    aes256GcmDecrypt(key, nonce, ciphertextWithTag, aad) {
      assertAesGcmKeyAndNonce(key, nonce);
      if (ciphertextWithTag.length < AES_256_GCM_TAG_BYTES) {
        throw new Error("AES-256-GCM ciphertext too short");
      }
      const cipher =
        aad && aad.length > 0 ? gcm(key, nonce, aad) : gcm(key, nonce);
      return cipher.decrypt(ciphertextWithTag);
    },
    sha256(data) {
      return sha256(data);
    },
    createSha256() {
      const hasher = sha256.create();
      return {
        update(chunk: Uint8Array) {
          hasher.update(chunk);
        },
        digest(): Uint8Array {
          return hasher.digest();
        },
      };
    },
    hmacSha256(key, data) {
      return hmac(sha256, key, data);
    },
    hkdfSha256(ikm, salt, info, length) {
      return hkdf(sha256, ikm, salt, info, length);
    },
  };
}

const nobleBackend = createNobleFastCryptoBackend();
let overrideBackend: FastCryptoBackend | null = null;

function getBackend(): FastCryptoBackend {
  return overrideBackend ?? nobleBackend;
}

export function setFastCryptoBackendForTests(
  backend: FastCryptoBackend | null,
): void {
  overrideBackend = backend;
}

export function getFastCryptoBackendName(): FastCryptoBackend["name"] {
  return getBackend().name;
}

export function aes256GcmEncrypt(
  key: Uint8Array,
  nonce: Uint8Array,
  plaintext: Uint8Array,
  aad?: Uint8Array,
): Uint8Array {
  return getBackend().aes256GcmEncrypt(key, nonce, plaintext, aad);
}

export function aes256GcmDecrypt(
  key: Uint8Array,
  nonce: Uint8Array,
  ciphertextWithTag: Uint8Array,
  aad?: Uint8Array,
): Uint8Array {
  return getBackend().aes256GcmDecrypt(key, nonce, ciphertextWithTag, aad);
}

export function fastSha256(data: Uint8Array): Uint8Array {
  return getBackend().sha256(data);
}

export function createFastSha256(): IncrementalSha256 {
  return getBackend().createSha256();
}

export function fastHmacSha256(key: Uint8Array, data: Uint8Array): Uint8Array {
  return getBackend().hmacSha256(key, data);
}

export function fastHkdfSha256(
  ikm: Uint8Array,
  salt: Uint8Array,
  info: Uint8Array,
  length: number,
): Uint8Array {
  return getBackend().hkdfSha256(ikm, salt, info, length);
}

export function secureRandomBytes(length: number): Uint8Array {
  const out = new Uint8Array(length);
  if (typeof globalThis.crypto?.getRandomValues === "function") {
    globalThis.crypto.getRandomValues(out);
    return out;
  }
  throw new Error("Secure random source is unavailable");
}

const HEX_CHARS = "0123456789abcdef";

export function bytesToHex(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i]!;
    out += HEX_CHARS[b >>> 4]! + HEX_CHARS[b & 0x0f]!;
  }
  return out;
}

export function hexToBytes(hex: string): Uint8Array {
  if (hex.length % 2 !== 0) {
    throw new Error("Invalid hex string length");
  }
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) {
    const byte = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
    if (Number.isNaN(byte)) {
      throw new Error("Invalid hex character");
    }
    out[i] = byte;
  }
  return out;
}
