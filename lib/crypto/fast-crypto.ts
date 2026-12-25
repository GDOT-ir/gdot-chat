/**
 * PERF-31: Fast crypto adapter for mesh transfers and attachment AEAD.
 *
 * - iOS / Android: uses react-native-quick-crypto (OpenSSL via Nitro) for
 *   AES-256-GCM, SHA-256 (one-shot & incremental), HMAC-SHA256, and HKDF-SHA256.
 *   Never calls quick-crypto install(), leaving global Buffer untouched.
 * - Web / Node tests (or when Nitro is unavailable): falls back to @noble.
 *
 * Outputs are byte-for-byte identical to @noble across both backends so old and
 * new clients interoperate seamlessly.
 */
import { gcm } from "@noble/ciphers/aes.js";
import { hkdf } from "@noble/hashes/hkdf.js";
import { hmac } from "@noble/hashes/hmac.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { Platform } from "react-native";
// ESM import so Metro/Vitest resolve aliases; do not call install() (keeps Buffer).
import * as QuickCrypto from "react-native-quick-crypto";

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

function toExactUint8(data: Uint8Array): Uint8Array {
  const out = new Uint8Array(data.byteLength);
  out.set(data);
  return out;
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

type QuickCryptoCipher = {
  setAAD(buf: unknown): unknown;
  setAuthTag(tag: unknown): unknown;
  getAuthTag(): Uint8Array;
  update(data: Uint8Array): Uint8Array;
  final(): Uint8Array;
};

type QuickCryptoHash = {
  update(data: Uint8Array): QuickCryptoHash;
  digest(): Uint8Array;
};

type QuickCryptoLike = {
  createCipheriv?: (
    alg: string,
    key: Uint8Array,
    iv: Uint8Array,
  ) => QuickCryptoCipher;
  createDecipheriv?: (
    alg: string,
    key: Uint8Array,
    iv: Uint8Array,
  ) => QuickCryptoCipher;
  createHash?: (alg: string) => QuickCryptoHash;
  createHmac?: (alg: string, key: Uint8Array) => QuickCryptoHash;
  hkdfSync?: (
    digest: string,
    ikm: Uint8Array,
    salt: Uint8Array,
    info: Uint8Array,
    keylen: number,
  ) => Uint8Array;
  Buffer?: {
    from(
      arrayBuffer: ArrayBufferLike,
      byteOffset?: number,
      length?: number,
    ): Uint8Array;
  };
};

function loadNativeBackend(): FastCryptoBackend | null {
  if (Platform.OS === "web") return null;

  const qc = QuickCrypto as unknown as QuickCryptoLike;
  if (
    typeof qc.createCipheriv !== "function" ||
    typeof qc.createDecipheriv !== "function" ||
    typeof qc.createHash !== "function" ||
    typeof qc.createHmac !== "function" ||
    typeof qc.hkdfSync !== "function"
  ) {
    return null;
  }

  const createCipheriv = qc.createCipheriv;
  const createDecipheriv = qc.createDecipheriv;
  const createHash = qc.createHash;
  const createHmac = qc.createHmac;
  const hkdfSync = qc.hkdfSync;
  const qcBuffer = qc.Buffer;

  const asBuf = (u8: Uint8Array): Uint8Array =>
    qcBuffer ? qcBuffer.from(u8.buffer, u8.byteOffset, u8.byteLength) : u8;

  // One tiny startup probe confirms Nitro HybridObjects are linked on this binary.
  try {
    const probe = createHash("sha256").update(new Uint8Array(0)).digest();
    if (!probe || probe.byteLength !== 32) return null;
  } catch {
    return null;
  }

  return {
    name: "native",
    aes256GcmEncrypt(key, nonce, plaintext, aad) {
      assertAesGcmKeyAndNonce(key, nonce);
      const cipher = createCipheriv("aes-256-gcm", asBuf(key), asBuf(nonce));
      if (aad && aad.length > 0) {
        cipher.setAAD(asBuf(aad));
      }
      const part1 = cipher.update(asBuf(plaintext));
      const part2 = cipher.final();
      const tag = cipher.getAuthTag();
      const out = new Uint8Array(
        part1.byteLength + part2.byteLength + tag.byteLength,
      );
      out.set(part1, 0);
      out.set(part2, part1.byteLength);
      out.set(tag, part1.byteLength + part2.byteLength);
      return out;
    },
    aes256GcmDecrypt(key, nonce, ciphertextWithTag, aad) {
      assertAesGcmKeyAndNonce(key, nonce);
      if (ciphertextWithTag.length < AES_256_GCM_TAG_BYTES) {
        throw new Error("AES-256-GCM ciphertext too short");
      }
      const split = ciphertextWithTag.length - AES_256_GCM_TAG_BYTES;
      const ct = ciphertextWithTag.subarray(0, split);
      const tag = ciphertextWithTag.subarray(split);
      const decipher = createDecipheriv(
        "aes-256-gcm",
        asBuf(key),
        asBuf(nonce),
      );
      if (aad && aad.length > 0) {
        decipher.setAAD(asBuf(aad));
      }
      decipher.setAuthTag(asBuf(tag));
      const part1 = decipher.update(asBuf(ct));
      const part2 = decipher.final();
      const out = new Uint8Array(part1.byteLength + part2.byteLength);
      out.set(part1, 0);
      out.set(part2, part1.byteLength);
      return out;
    },
    sha256(data) {
      return toExactUint8(createHash("sha256").update(asBuf(data)).digest());
    },
    createSha256() {
      const hasher = createHash("sha256");
      return {
        update(chunk: Uint8Array) {
          hasher.update(asBuf(chunk));
        },
        digest(): Uint8Array {
          return toExactUint8(hasher.digest());
        },
      };
    },
    hmacSha256(key, data) {
      return toExactUint8(
        createHmac("sha256", asBuf(key)).update(asBuf(data)).digest(),
      );
    },
    hkdfSha256(ikm, salt, info, length) {
      return toExactUint8(
        hkdfSync("sha256", asBuf(ikm), asBuf(salt), asBuf(info), length),
      );
    },
  };
}

const nobleBackend = createNobleFastCryptoBackend();
let resolvedDefaultBackend: FastCryptoBackend | null = null;
let overrideBackend: FastCryptoBackend | null = null;

function getBackend(): FastCryptoBackend {
  if (overrideBackend) return overrideBackend;
  if (!resolvedDefaultBackend) {
    resolvedDefaultBackend = loadNativeBackend() ?? nobleBackend;
  }
  return resolvedDefaultBackend;
}

/** Test-only seam to swap between @noble and a custom/native backend. */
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
