import {
  bytesToBase64,
  base64ToBytes,
  textToBytes,
  bytesToText,
} from "@/lib/crypto/encoding";
import {
  fastHkdfSha256,
  fastSha256,
  secureRandomBytes,
} from "@/lib/crypto/fast-crypto";
import {
  decryptChunk,
  encryptChunk,
  generateNoncePrefix,
} from "@/lib/crypto/media-aead";
import {
  MEDIA_GCM_TAG_BYTES,
  MEDIA_KEY_BYTES,
  MEDIA_NONCE_PREFIX_BYTES,
} from "@/lib/protocol/payload";

export const PROFILE_KEY_BYTES = MEDIA_KEY_BYTES; // 32 bytes
export const PROFILE_PHOTO_MAX_PLAIN_BYTES = 256 * 1024; // 256 KiB
export const PROFILE_PHOTO_MAX_BLOB_BYTES =
  PROFILE_PHOTO_MAX_PLAIN_BYTES + MEDIA_NONCE_PREFIX_BYTES + MEDIA_GCM_TAG_BYTES;
export const PROFILE_PREVIEW_MAX_BYTES = 4 * 1024; // 4 KiB
export const PROFILE_DISPLAY_NAME_MAX_CHARS = 64;

/** Fixed padding buckets (bytes of padded plaintext container) to prevent exact-size fingerprinting. */
export const PROFILE_PHOTO_PAD_BUCKETS = [
  32 * 1024,
  64 * 1024,
  128 * 1024,
  256 * 1024,
] as const;

const HKDF_SALT = new Uint8Array(0);
const INFO_PHOTO = textToBytes("gdot-profile-photo-v1");
const INFO_NAME = textToBytes("gdot-profile-name-v1");
const INFO_PREVIEW = textToBytes("gdot-profile-preview-v1");

// Control characters (C0/C1/DEL) and Unicode bidi override/isolate characters.
const UNSAFE_NAME_CHARS_RE = /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069\u200e\u200f\u061c]/g;

export class ProfileCryptoError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProfileCryptoError";
  }
}

export const PROFILE_DOWNLOAD_TOKEN_BYTES = 32;

export function generateProfileDownloadToken(): string {
  return bytesToBase64(secureRandomBytes(PROFILE_DOWNLOAD_TOKEN_BYTES));
}

export function hashProfileDownloadToken(tokenBase64: string): string {
  const raw = base64ToBytes(tokenBase64);
  if (raw.length !== PROFILE_DOWNLOAD_TOKEN_BYTES) {
    throw new ProfileCryptoError("downloadToken must be 32 bytes");
  }
  return bytesToBase64(fastSha256(raw));
}

export function generateProfileKey(): Uint8Array {
  return secureRandomBytes(PROFILE_KEY_BYTES);
}

function assertProfileKey(key: Uint8Array): void {
  if (!(key instanceof Uint8Array) || key.length !== PROFILE_KEY_BYTES) {
    throw new ProfileCryptoError("profileKey must be 32 bytes");
  }
}

export function deriveProfilePhotoKey(profileKey: Uint8Array): Uint8Array {
  assertProfileKey(profileKey);
  return fastHkdfSha256(profileKey, HKDF_SALT, INFO_PHOTO, PROFILE_KEY_BYTES);
}

export function deriveProfileNameKey(profileKey: Uint8Array): Uint8Array {
  assertProfileKey(profileKey);
  return fastHkdfSha256(profileKey, HKDF_SALT, INFO_NAME, PROFILE_KEY_BYTES);
}

export function deriveProfilePreviewKey(profileKey: Uint8Array): Uint8Array {
  assertProfileKey(profileKey);
  return fastHkdfSha256(profileKey, HKDF_SALT, INFO_PREVIEW, PROFILE_KEY_BYTES);
}

/**
 * Strips control and bidi-override characters, collapses whitespace, and caps length at 64 chars.
 */
export function sanitizeProfileDisplayName(raw: string): string {
  const cleaned = raw.replace(UNSAFE_NAME_CHARS_RE, "").trim().replace(/\s+/g, " ");
  if (!cleaned) return "";
  return Array.from(cleaned).slice(0, PROFILE_DISPLAY_NAME_MAX_CHARS).join("");
}

/**
 * Wraps image bytes in a bucket-padded container: uint32be(imageLen) || imageBytes || zeroPad.
 * Output size is always one of PROFILE_PHOTO_PAD_BUCKETS (32, 64, 128, or 256 KiB).
 */
export function padProfilePhotoPlaintext(imageBytes: Uint8Array): Uint8Array {
  if (imageBytes.length === 0) {
    throw new ProfileCryptoError("profile photo is empty");
  }
  const minContainer = 4 + imageBytes.length;
  const bucket = PROFILE_PHOTO_PAD_BUCKETS.find((b) => b >= minContainer);
  if (!bucket) {
    throw new ProfileCryptoError("profile photo exceeds 256 KiB padded limit");
  }
  const out = new Uint8Array(bucket);
  out[0] = (imageBytes.length >>> 24) & 0xff;
  out[1] = (imageBytes.length >>> 16) & 0xff;
  out[2] = (imageBytes.length >>> 8) & 0xff;
  out[3] = imageBytes.length & 0xff;
  out.set(imageBytes, 4);
  return out;
}

export function unpadProfilePhotoPlaintext(padded: Uint8Array): Uint8Array {
  if (padded.length < 5) {
    throw new ProfileCryptoError("padded profile photo too short");
  }
  const len =
    ((padded[0]! << 24) | (padded[1]! << 16) | (padded[2]! << 8) | padded[3]!) >>> 0;
  if (len === 0 || 4 + len > padded.length) {
    throw new ProfileCryptoError("invalid padded profile photo length");
  }
  // Verify padding bytes are zero to reject malformed containers.
  for (let i = 4 + len; i < padded.length; i++) {
    if (padded[i] !== 0) {
      throw new ProfileCryptoError("non-zero padding in profile photo container");
    }
  }
  return padded.slice(4, 4 + len);
}

/**
 * Encrypts a profile photo into a single wire blob:
 *   noncePrefix(8B) || AES-256-GCM(photoKey, chunkNonce(v2, blobId, 0), paddedPhoto, AAD)
 * Returns the blob bytes and their SHA-256 digest.
 */
export function encryptProfilePhotoBlob(params: {
  profileKey: Uint8Array;
  blobId: string;
  imageBytes: Uint8Array;
  noncePrefix?: Uint8Array;
}): { blob: Uint8Array; sha256: Uint8Array } {
  if (!params.blobId) {
    throw new ProfileCryptoError("blobId is required");
  }
  const photoKey = deriveProfilePhotoKey(params.profileKey);
  const padded = padProfilePhotoPlaintext(params.imageBytes);
  const noncePrefix = params.noncePrefix ?? generateNoncePrefix();
  const ciphertext = encryptChunk({
    key: photoKey,
    noncePrefix,
    attachmentId: params.blobId,
    chunkIndex: 0,
    chunkCount: 1,
    plaintextSize: padded.length,
    plaintext: padded,
  });
  const blob = new Uint8Array(MEDIA_NONCE_PREFIX_BYTES + ciphertext.length);
  blob.set(noncePrefix, 0);
  blob.set(ciphertext, MEDIA_NONCE_PREFIX_BYTES);
  const sha256 = fastSha256(blob);
  return { blob, sha256 };
}

export function decryptProfilePhotoBlob(params: {
  profileKey: Uint8Array;
  blobId: string;
  blob: Uint8Array;
  expectedSha256?: Uint8Array;
}): Uint8Array {
  if (!params.blobId) {
    throw new ProfileCryptoError("blobId is required");
  }
  if (
    params.blob.length < MEDIA_NONCE_PREFIX_BYTES + MEDIA_GCM_TAG_BYTES + 5 ||
    params.blob.length > PROFILE_PHOTO_MAX_BLOB_BYTES
  ) {
    throw new ProfileCryptoError("profile photo blob size out of range");
  }
  if (params.expectedSha256) {
    const actual = fastSha256(params.blob);
    if (!constantTimeEqual(actual, params.expectedSha256)) {
      throw new ProfileCryptoError("profile photo blob hash mismatch");
    }
  }
  const photoKey = deriveProfilePhotoKey(params.profileKey);
  const noncePrefix = params.blob.subarray(0, MEDIA_NONCE_PREFIX_BYTES);
  const ciphertext = params.blob.subarray(MEDIA_NONCE_PREFIX_BYTES);
  const plainSize = ciphertext.length - MEDIA_GCM_TAG_BYTES;
  const padded = decryptChunk({
    key: photoKey,
    noncePrefix,
    attachmentId: params.blobId,
    chunkIndex: 0,
    chunkCount: 1,
    plaintextSize: plainSize,
    ciphertext,
  });
  return unpadProfilePhotoPlaintext(padded);
}

/**
 * Encrypts a small metadata-free preview (<= 4 KiB) bound to a fresh random versionId.
 * Wire layout: base64(noncePrefix(8B) || ciphertext || tag(16B)).
 */
export function encryptProfilePreview(params: {
  profileKey: Uint8Array;
  versionId: string;
  previewBytes: Uint8Array;
  noncePrefix?: Uint8Array;
}): string {
  if (!params.versionId) throw new ProfileCryptoError("versionId is required");
  if (params.previewBytes.length === 0 || params.previewBytes.length > PROFILE_PREVIEW_MAX_BYTES) {
    throw new ProfileCryptoError("preview size out of range");
  }
  const previewKey = deriveProfilePreviewKey(params.profileKey);
  const noncePrefix = params.noncePrefix ?? generateNoncePrefix();
  const ciphertext = encryptChunk({
    key: previewKey,
    noncePrefix,
    attachmentId: params.versionId,
    chunkIndex: 0,
    chunkCount: 1,
    plaintextSize: params.previewBytes.length,
    plaintext: params.previewBytes,
  });
  const out = new Uint8Array(MEDIA_NONCE_PREFIX_BYTES + ciphertext.length);
  out.set(noncePrefix, 0);
  out.set(ciphertext, MEDIA_NONCE_PREFIX_BYTES);
  return bytesToBase64(out);
}

export function decryptProfilePreview(params: {
  profileKey: Uint8Array;
  versionId: string;
  encoded: string;
}): Uint8Array {
  if (!params.versionId) throw new ProfileCryptoError("versionId is required");
  const raw = base64ToBytes(params.encoded);
  if (
    raw.length < MEDIA_NONCE_PREFIX_BYTES + MEDIA_GCM_TAG_BYTES + 1 ||
    raw.length > MEDIA_NONCE_PREFIX_BYTES + MEDIA_GCM_TAG_BYTES + PROFILE_PREVIEW_MAX_BYTES
  ) {
    throw new ProfileCryptoError("encrypted preview size out of range");
  }
  const previewKey = deriveProfilePreviewKey(params.profileKey);
  const noncePrefix = raw.subarray(0, MEDIA_NONCE_PREFIX_BYTES);
  const ciphertext = raw.subarray(MEDIA_NONCE_PREFIX_BYTES);
  const plainSize = ciphertext.length - MEDIA_GCM_TAG_BYTES;
  return decryptChunk({
    key: previewKey,
    noncePrefix,
    attachmentId: params.versionId,
    chunkIndex: 0,
    chunkCount: 1,
    plaintextSize: plainSize,
    ciphertext,
  });
}

/**
 * Encrypts a sanitized display name (<= 64 chars) bound to a fresh random versionId.
 */
export function encryptProfileDisplayName(params: {
  profileKey: Uint8Array;
  versionId: string;
  displayName: string;
  noncePrefix?: Uint8Array;
}): string {
  if (!params.versionId) throw new ProfileCryptoError("versionId is required");
  const clean = sanitizeProfileDisplayName(params.displayName);
  if (!clean) throw new ProfileCryptoError("display name is empty");
  const plain = textToBytes(clean);
  const nameKey = deriveProfileNameKey(params.profileKey);
  const noncePrefix = params.noncePrefix ?? generateNoncePrefix();
  const ciphertext = encryptChunk({
    key: nameKey,
    noncePrefix,
    attachmentId: params.versionId,
    chunkIndex: 0,
    chunkCount: 1,
    plaintextSize: plain.length,
    plaintext: plain,
  });
  const out = new Uint8Array(MEDIA_NONCE_PREFIX_BYTES + ciphertext.length);
  out.set(noncePrefix, 0);
  out.set(ciphertext, MEDIA_NONCE_PREFIX_BYTES);
  return bytesToBase64(out);
}

export function decryptProfileDisplayName(params: {
  profileKey: Uint8Array;
  versionId: string;
  encoded: string;
}): string {
  if (!params.versionId) throw new ProfileCryptoError("versionId is required");
  const raw = base64ToBytes(params.encoded);
  // 64 Unicode chars can be up to 256 UTF-8 bytes.
  if (
    raw.length < MEDIA_NONCE_PREFIX_BYTES + MEDIA_GCM_TAG_BYTES + 1 ||
    raw.length > MEDIA_NONCE_PREFIX_BYTES + MEDIA_GCM_TAG_BYTES + 256
  ) {
    throw new ProfileCryptoError("encrypted display name size out of range");
  }
  const nameKey = deriveProfileNameKey(params.profileKey);
  const noncePrefix = raw.subarray(0, MEDIA_NONCE_PREFIX_BYTES);
  const ciphertext = raw.subarray(MEDIA_NONCE_PREFIX_BYTES);
  const plainSize = ciphertext.length - MEDIA_GCM_TAG_BYTES;
  const plain = decryptChunk({
    key: nameKey,
    noncePrefix,
    attachmentId: params.versionId,
    chunkIndex: 0,
    chunkCount: 1,
    plaintextSize: plainSize,
    ciphertext,
  });
  return sanitizeProfileDisplayName(bytesToText(plain));
}

export function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a[i]! ^ b[i]!;
  }
  return diff === 0;
}
