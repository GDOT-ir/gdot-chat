/**
 * P2-02 (Option 2): Time-bucket AEAD sealing for disappearing messages and previews.
 *
 * Each disappearing message's plaintext (and conversation preview) is sealed with a random
 * 32-byte key tied to its expiration time bucket (default 60s windows). Bucket keys live in
 * the PII-free sidecar manifest (expiry-reaper-manifest.json) so Android/iOS background tasks
 * can shred expired keys while the app is closed — without ever opening SQLCipher or weakening
 * the PIN-only database key.
 *
 * Envelope format: "gdot-exp1:<bucketId>:<base64(nonce12 || ciphertext || tag16)>"
 * Legacy unsealed plaintexts (without the "gdot-exp1:" prefix) remain 100% readable.
 */
import { gcm } from "@noble/ciphers/aes.js";
import { randomBytes } from "@noble/hashes/utils.js";

import { base64ToBytes, bytesToBase64, bytesToText, textToBytes } from "@/lib/crypto/encoding";

export const EXP_SEAL_PREFIX = "gdot-exp1:";
export const DEFAULT_BUCKET_WINDOW_MS = 60_000;
export const BUCKET_KEY_BYTES = 32;
const NONCE_BYTES = 12;
const TAG_BYTES = 16;

export type BucketWindow = {
  bucketId: string;
  expiresAtMs: number;
};

export type UnsealResult =
  | { ok: true; plaintext: string; sealed: boolean; bucketId?: string }
  | { ok: false; shredded: true; bucketId: string };

/** True if the string is a time-bucket-sealed disappearing payload. */
export function isSealedExpiringText(value: string): boolean {
  return value.startsWith(EXP_SEAL_PREFIX);
}

/** Extract the bucketId from a sealed envelope, or null if not sealed / malformed. */
export function extractSealedBucketId(value: string): string | null {
  if (!isSealedExpiringText(value)) return null;
  const rest = value.slice(EXP_SEAL_PREFIX.length);
  const sep = rest.indexOf(":");
  if (sep <= 0) return null;
  return rest.slice(0, sep);
}

/**
 * Map an exact expiry timestamp to the end of its discrete time bucket.
 * The bucket always expires at or slightly after expiresAtMs (within at most windowMs),
 * so keys are never shredded early while short timers (30s-5m) shred promptly.
 */
export function bucketForExpiry(
  expiresAtMs: number,
  windowMs: number = DEFAULT_BUCKET_WINDOW_MS,
): BucketWindow {
  const safeWindow = Number.isFinite(windowMs) && windowMs >= 1_000 ? Math.floor(windowMs) : DEFAULT_BUCKET_WINDOW_MS;
  const safeExpiry = Number.isFinite(expiresAtMs) && expiresAtMs > 0 ? expiresAtMs : safeWindow;
  const endMs = Math.ceil(safeExpiry / safeWindow) * safeWindow;
  return { bucketId: String(endMs), expiresAtMs: endMs };
}

/** Generate a fresh 32-byte random bucket key. */
export function generateBucketKey(): Uint8Array {
  return randomBytes(BUCKET_KEY_BYTES);
}

/** Best-effort zeroization of key bytes in memory. */
export function zeroBytes(bytes: Uint8Array): void {
  bytes.fill(0);
}

function buildAad(bucketId: string, contextId: string): Uint8Array {
  return textToBytes(EXP_SEAL_PREFIX + bucketId + ":" + contextId);
}

/**
 * Seal a plaintext string under a time-bucket key with AES-256-GCM.
 * contextId (e.g. messageId or "preview:" + conversationId) is bound as AAD so ciphertexts
 * cannot be transplanted across rows.
 */
export function sealExpiringText(
  plaintext: string,
  bucketKey: Uint8Array,
  bucketId: string,
  contextId: string,
): string {
  if (bucketKey.length !== BUCKET_KEY_BYTES) {
    throw new Error("Invalid bucket key length: " + bucketKey.length);
  }
  const nonce = randomBytes(NONCE_BYTES);
  const aad = buildAad(bucketId, contextId);
  const cipher = gcm(bucketKey, nonce, aad).encrypt(textToBytes(plaintext));
  const packed = new Uint8Array(NONCE_BYTES + cipher.length);
  packed.set(nonce, 0);
  packed.set(cipher, NONCE_BYTES);
  return EXP_SEAL_PREFIX + bucketId + ":" + bytesToBase64(packed);
}

/**
 * Transparently unseal a time-bucket-sealed string.
 * - Unsealed legacy strings pass through unchanged (sealed: false).
 * - Sealed strings whose bucket key has been shredded (missing) or fail auth return
 *   { ok: false, shredded: true, bucketId } so callers never crash or leak raw ciphertext.
 */
export function unsealExpiringText(
  value: string,
  getBucketKey: (bucketId: string) => Uint8Array | null,
  contextId: string,
): UnsealResult {
  if (!isSealedExpiringText(value)) {
    return { ok: true, plaintext: value, sealed: false };
  }
  const rest = value.slice(EXP_SEAL_PREFIX.length);
  const sep = rest.indexOf(":");
  if (sep <= 0) {
    return { ok: false, shredded: true, bucketId: "" };
  }
  const bucketId = rest.slice(0, sep);
  const payloadB64 = rest.slice(sep + 1);
  const key = getBucketKey(bucketId);
  if (!key || key.length !== BUCKET_KEY_BYTES) {
    return { ok: false, shredded: true, bucketId };
  }
  try {
    const packed = base64ToBytes(payloadB64);
    if (packed.length < NONCE_BYTES + TAG_BYTES) {
      return { ok: false, shredded: true, bucketId };
    }
    const nonce = packed.subarray(0, NONCE_BYTES);
    const cipher = packed.subarray(NONCE_BYTES);
    const aad = buildAad(bucketId, contextId);
    const plainBytes = gcm(key, nonce, aad).decrypt(cipher);
    return { ok: true, plaintext: bytesToText(plainBytes), sealed: true, bucketId };
  } catch {
    return { ok: false, shredded: true, bucketId };
  }
}

export type ExpiringTextCodec = {
  /** Unseal a message plaintext. Returns null if the bucket key was shredded. */
  unsealMessage(messageId: string, value: string): string | null;
  /** Unseal a conversation/group preview. Returns "" if the bucket key was shredded. */
  unsealPreview(conversationId: string, value: string): string;
};
