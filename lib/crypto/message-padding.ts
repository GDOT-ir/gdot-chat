/**
 * Fixed 1 KiB plaintext padding (ISO/IEC 7816-4: plaintext || 0x80 || 0x00*) applied
 * before Signal / Sender-Key encryption so libsignal sealed-sender envelopes hide
 * message lengths in 1024-byte buckets for both 1:1 and group chats.
 */

export const MESSAGE_PADDING_BUCKET_BYTES = 1024;

export type MessagePaddingErrorCode =
  | "INVALID_LENGTH"
  | "MISSING_DELIMITER"
  | "NON_ZERO_PADDING"
  | "NON_CANONICAL_BUCKET";

export class MessagePaddingError extends Error {
  constructor(
    public readonly code: MessagePaddingErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "MessagePaddingError";
  }
}

/** Computes the canonical padded byte length for `rawLength` bytes of plaintext. */
export function paddedMessageLength(
  rawLength: number,
  bucket = MESSAGE_PADDING_BUCKET_BYTES,
): number {
  return Math.max(bucket, Math.ceil((rawLength + 1) / bucket) * bucket);
}

/**
 * Pads `plain` to `max(1024, next multiple of 1024)` bytes using a mandatory 0x80
 * delimiter followed by 0x00 bytes.
 */
export function padMessagePlaintext(
  plain: Uint8Array,
  bucket = MESSAGE_PADDING_BUCKET_BYTES,
): Uint8Array {
  const paddedLen = paddedMessageLength(plain.length, bucket);
  const out = new Uint8Array(paddedLen);
  out.set(plain, 0);
  out[plain.length] = 0x80;
  // Remaining bytes are zero-initialized by Uint8Array.
  return out;
}

/**
 * Strictly validates and removes 1 KiB ISO/IEC 7816-4 padding.
 * Rejects non-bucket lengths, missing 0x80 delimiter, non-zero trailing bytes,
 * and non-canonical (over-padded) bucket sizes.
 */
export function unpadMessagePlaintext(
  padded: Uint8Array,
  bucket = MESSAGE_PADDING_BUCKET_BYTES,
): Uint8Array {
  if (padded.length < bucket || padded.length % bucket !== 0) {
    throw new MessagePaddingError(
      "INVALID_LENGTH",
      `Padded message length ${padded.length} is not a positive multiple of ${bucket} bytes`,
    );
  }
  let idx = padded.length - 1;
  while (idx >= 0 && padded[idx] === 0x00) {
    idx--;
  }
  if (idx < 0) {
    throw new MessagePaddingError("MISSING_DELIMITER", "Padded message contains no 0x80 delimiter");
  }
  if (padded[idx] !== 0x80) {
    throw new MessagePaddingError(
      "NON_ZERO_PADDING",
      `Invalid padding byte 0x${padded[idx]!.toString(16)} before 0x80 delimiter`,
    );
  }
  const expectedLen = paddedMessageLength(idx, bucket);
  if (padded.length !== expectedLen) {
    throw new MessagePaddingError(
      "NON_CANONICAL_BUCKET",
      `Non-canonical padded length ${padded.length} for ${idx}-byte plaintext (expected ${expectedLen})`,
    );
  }
  return padded.slice(0, idx);
}
