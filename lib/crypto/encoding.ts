const B64_ALPHABET =
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const PAD = 61; // "="
const CHUNK = 0x3ffc; // 16380 chars: multiple of 4, safe for String.fromCharCode.apply

/** ASCII codes of the 64 Base64 characters. */
const ENCODE_TABLE = new Uint8Array(64);
/** Reverse table: ASCII code -> 6-bit value, -1 for invalid characters. */
const DECODE_TABLE = new Int8Array(128).fill(-1);
for (let i = 0; i < 64; i++) {
  const c = B64_ALPHABET.charCodeAt(i);
  ENCODE_TABLE[i] = c;
  DECODE_TABLE[c] = i;
}

function asciiToString(codes: Uint8Array): string {
  const parts: string[] = [];
  for (let i = 0; i < codes.length; i += CHUNK) {
    const slice = codes.subarray(i, Math.min(i + CHUNK, codes.length));
    parts.push(String.fromCharCode.apply(null, slice as unknown as number[]));
  }
  return parts.join("");
}

/**
 * Pure-JS lookup-table Base64 encoder (standard alphabet, padded).
 * Builds the ASCII output into one pre-sized Uint8Array, then converts it to a
 * string in 16 KB slices: O(n), no per-byte string concatenation (fast on Hermes).
 */
export function encodeBase64Pure(bytes: Uint8Array): string {
  const len = bytes.length;
  if (len === 0) return "";
  const out = new Uint8Array(Math.ceil(len / 3) * 4);
  const full = len - (len % 3);
  let o = 0;
  for (let i = 0; i < full; i += 3) {
    const n = (bytes[i]! << 16) | (bytes[i + 1]! << 8) | bytes[i + 2]!;
    out[o++] = ENCODE_TABLE[(n >>> 18) & 63]!;
    out[o++] = ENCODE_TABLE[(n >>> 12) & 63]!;
    out[o++] = ENCODE_TABLE[(n >>> 6) & 63]!;
    out[o++] = ENCODE_TABLE[n & 63]!;
  }
  const rem = len - full;
  if (rem === 1) {
    const n = bytes[full]! << 16;
    out[o++] = ENCODE_TABLE[(n >>> 18) & 63]!;
    out[o++] = ENCODE_TABLE[(n >>> 12) & 63]!;
    out[o++] = PAD;
    out[o++] = PAD;
  } else if (rem === 2) {
    const n = (bytes[full]! << 16) | (bytes[full + 1]! << 8);
    out[o++] = ENCODE_TABLE[(n >>> 18) & 63]!;
    out[o++] = ENCODE_TABLE[(n >>> 12) & 63]!;
    out[o++] = ENCODE_TABLE[(n >>> 6) & 63]!;
    out[o++] = PAD;
  }
  return asciiToString(out);
}

function isAsciiWhitespace(c: number): boolean {
  return c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0c || c === 0x0d;
}

/**
 * Pure-JS lookup-table Base64 decoder with the same contract as atob():
 * ASCII whitespace is ignored, padding is optional, and any invalid character,
 * misplaced "=", or impossible length throws an Error.
 */
export function decodeBase64Pure(b64: string): Uint8Array {
  // Collect 6-bit values (skipping whitespace) and validate characters.
  const values = new Uint8Array(b64.length);
  let n = 0;
  let padCount = 0;
  for (let i = 0; i < b64.length; i++) {
    const c = b64.charCodeAt(i);
    if (isAsciiWhitespace(c)) continue;
    if (c === PAD) {
      padCount++;
      continue;
    }
    if (padCount > 0) throw new Error("Invalid base64: data after padding");
    const v = c < 128 ? DECODE_TABLE[c]! : -1;
    if (v < 0) throw new Error("Invalid base64 character");
    values[n++] = v;
  }
  if (padCount > 2) throw new Error("Invalid base64: too much padding");
  if (padCount > 0 && (n + padCount) % 4 !== 0) {
    throw new Error("Invalid base64: bad padding");
  }
  const rem = n % 4;
  if (rem === 1) throw new Error("Invalid base64 length");
  const outLen = Math.floor(n / 4) * 3 + (rem === 0 ? 0 : rem - 1);
  const out = new Uint8Array(outLen);
  const full = n - rem;
  let o = 0;
  for (let i = 0; i < full; i += 4) {
    const x =
      (values[i]! << 18) |
      (values[i + 1]! << 12) |
      (values[i + 2]! << 6) |
      values[i + 3]!;
    out[o++] = (x >>> 16) & 255;
    out[o++] = (x >>> 8) & 255;
    out[o++] = x & 255;
  }
  if (rem === 2) {
    out[o++] = ((values[full]! << 2) | (values[full + 1]! >>> 4)) & 255;
  } else if (rem === 3) {
    const x =
      (values[full]! << 12) | (values[full + 1]! << 6) | values[full + 2]!;
    out[o++] = (x >>> 10) & 255;
    out[o++] = (x >>> 2) & 255;
  }
  return out;
}

/** Standard padded Base64. Uses Buffer when present (zero-copy view), else the pure-JS table encoder. */
export function bytesToBase64(bytes: Uint8Array): string {
  if (typeof Buffer !== "undefined") {
    return Buffer.from(
      bytes.buffer,
      bytes.byteOffset,
      bytes.byteLength,
    ).toString("base64");
  }
  return encodeBase64Pure(bytes);
}

/**
 * Decodes standard Base64 (atob-compatible contract: throws on invalid input).
 * Always uses the strict pure-JS decoder so behavior is identical on Node and Hermes.
 */
export function base64ToBytes(b64: string): Uint8Array {
  return decodeBase64Pure(b64);
}

export function bytesToBase64Url(bytes: Uint8Array): string {
  return bytesToBase64(bytes)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
}

export function base64UrlToBytes(b64url: string): Uint8Array {
  const padded = b64url.replace(/-/g, "+").replace(/_/g, "/");
  const pad =
    padded.length % 4 === 0 ? "" : "=".repeat(4 - (padded.length % 4));
  return base64ToBytes(padded + pad);
}

export function textToBytes(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

export function bytesToText(bytes: Uint8Array): string {
  return new TextDecoder().decode(bytes);
}
