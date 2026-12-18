/**
 * Round 6 Part 6a — Sealed Sender cryptographic codecs & envelope wrapper.
 *
 * Mirrors server/GdotChat.Application/SealedSender/SenderCertCodec.cs byte-for-byte.
 */
import { gcm } from "@noble/ciphers/aes.js";
import { ed25519, x25519 } from "@noble/curves/ed25519";
import { hkdf } from "@noble/hashes/hkdf.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { randomBytes } from "@noble/hashes/utils.js";

export const SENDER_CERT_DOMAIN = "gdot/sender-cert/v1";
export const SEALED_SENDER_DOMAIN = "gdot/sealed-sender/v1";
export const DELIVERY_KEY_DOMAIN = "gdot/delivery-key/v1";

export const SENDER_CERT_BODY_LENGTH = 19 + 16 + 16 + 16 + 32 + 8 + 8 + 8; // 123
export const SENDER_CERT_SIG_LENGTH = 64;
export const SENDER_CERT_TOTAL_LENGTH = SENDER_CERT_BODY_LENGTH + SENDER_CERT_SIG_LENGTH; // 187

export const SEALED_ENVELOPE_VERSION = 0x01;
export const SEALED_PADDING_BUCKET_BYTES = 256;
export const DELIVERY_ACCESS_KEY_BYTES = 16;
export const DEFAULT_CERT_CLOCK_SKEW_MS = 5 * 60 * 1000;

const ascii = (s: string): Uint8Array => {
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
};

const CERT_DOMAIN_BYTES = ascii(SENDER_CERT_DOMAIN);
const SEALED_DOMAIN_BYTES = ascii(SEALED_SENDER_DOMAIN);
const DELIVERY_DOMAIN_BYTES = ascii(DELIVERY_KEY_DOMAIN);

export class SealedSenderError extends Error {
  constructor(
    readonly code:
      | "BAD_CERT_FORMAT"
      | "BAD_CERT_SIGNATURE"
      | "CERT_EXPIRED"
      | "CERT_NOT_YET_VALID"
      | "CERT_WRONG_SERVER"
      | "BAD_SEALED_FORMAT"
      | "UNSEAL_FAILED"
      | "UNVERIFIED_SENDER"
      | "IDENTITY_MISMATCH"
      | "MISSING_SENDER_KEY",
    message: string,
  ) {
    super(message);
    this.name = "SealedSenderError";
  }
}

export interface ParsedSenderCertificate {
  serverIdBytes: Uint8Array;
  userId: string;
  deviceId: string;
  identityKey32: Uint8Array;
  listVersion: number;
  issuedAtMs: number;
  expiresAtMs: number;
  body: Uint8Array;
  signature: Uint8Array;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function uuidToBytes(uuid: string): Uint8Array {
  const clean = uuid.trim().replace(/-/g, "");
  if (clean.length !== 32 || !/^[0-9a-fA-F]{32}$/.test(clean)) {
    throw new Error("Invalid UUID: " + uuid);
  }
  const out = new Uint8Array(16);
  for (let i = 0; i < 16; i++) {
    out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

export function bytesToUuid(bytes: Uint8Array): string {
  if (bytes.length !== 16) throw new Error("Expected 16 bytes for UUID, got " + bytes.length);
  let hex = "";
  for (let i = 0; i < 16; i++) {
    hex += bytes[i]!.toString(16).padStart(2, "0");
  }
  return hex.slice(0, 8) + "-" + hex.slice(8, 12) + "-" + hex.slice(12, 16) + "-" + hex.slice(16, 20) + "-" + hex.slice(20);
}

export function resolveServerIdBytes(serverId: string): Uint8Array {
  const trimmed = serverId.trim().toLowerCase();
  if (UUID_RE.test(trimmed)) return uuidToBytes(trimmed);
  const utf8 = new TextEncoder().encode(trimmed);
  return sha256(utf8).slice(0, 16);
}

export function normalizeIdentityKey32(key: Uint8Array): Uint8Array {
  if (key.length === 32) return key;
  if (key.length === 33 && key[0] === 0x05) return key.slice(1);
  throw new Error("Identity key must be 32 or 33 (0x05-prefixed) bytes, got " + key.length);
}

export function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i]! ^ b[i]!;
  return diff === 0;
}

function concatBytes(...parts: Uint8Array[]): Uint8Array {
  let total = 0;
  for (const p of parts) total += p.length;
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

function readU64BE(buf: Uint8Array, off: number): number {
  const dv = new DataView(buf.buffer, buf.byteOffset + off, 8);
  return dv.getUint32(0, false) * 0x1_0000_0000 + dv.getUint32(4, false);
}

function readI64BE(buf: Uint8Array, off: number): number {
  const dv = new DataView(buf.buffer, buf.byteOffset + off, 8);
  return dv.getInt32(0, false) * 0x1_0000_0000 + dv.getUint32(4, false);
}

function writeU64BE(buf: Uint8Array, off: number, val: number): void {
  const dv = new DataView(buf.buffer, buf.byteOffset + off, 8);
  dv.setUint32(0, Math.floor(val / 0x1_0000_0000), false);
  dv.setUint32(4, val >>> 0, false);
}

function writeI64BE(buf: Uint8Array, off: number, val: number): void {
  const dv = new DataView(buf.buffer, buf.byteOffset + off, 8);
  dv.setInt32(0, Math.floor(val / 0x1_0000_0000), false);
  dv.setUint32(4, val >>> 0, false);
}

export function encodeSenderCertificateBody(params: {
  serverId: string;
  userId: string;
  deviceId: string;
  identityKey: Uint8Array;
  listVersion: number;
  issuedAtMs: number;
  expiresAtMs: number;
}): Uint8Array {
  const buf = new Uint8Array(SENDER_CERT_BODY_LENGTH);
  let o = 0;
  buf.set(CERT_DOMAIN_BYTES, o); o += 19;
  buf.set(resolveServerIdBytes(params.serverId), o); o += 16;
  buf.set(uuidToBytes(params.userId), o); o += 16;
  buf.set(uuidToBytes(params.deviceId), o); o += 16;
  buf.set(normalizeIdentityKey32(params.identityKey), o); o += 32;
  writeU64BE(buf, o, params.listVersion); o += 8;
  writeI64BE(buf, o, params.issuedAtMs); o += 8;
  writeI64BE(buf, o, params.expiresAtMs);
  return buf;
}

export function signSenderCertificate(
  seed32: Uint8Array,
  params: Parameters<typeof encodeSenderCertificateBody>[0],
): Uint8Array {
  const body = encodeSenderCertificateBody(params);
  const sig = ed25519.sign(body, seed32);
  return concatBytes(body, sig);
}

export function parseSenderCertificate(certBytes: Uint8Array): ParsedSenderCertificate {
  if (certBytes.length !== SENDER_CERT_TOTAL_LENGTH) {
    throw new SealedSenderError("BAD_CERT_FORMAT", "Sender certificate must be 187 bytes, got " + certBytes.length);
  }
  const domain = certBytes.slice(0, 19);
  if (!bytesEqual(domain, CERT_DOMAIN_BYTES)) {
    throw new SealedSenderError("BAD_CERT_FORMAT", "Invalid sender certificate domain prefix");
  }
  let o = 19;
  const serverIdBytes = certBytes.slice(o, o + 16); o += 16;
  const userId = bytesToUuid(certBytes.slice(o, o + 16)); o += 16;
  const deviceId = bytesToUuid(certBytes.slice(o, o + 16)); o += 16;
  const identityKey32 = certBytes.slice(o, o + 32); o += 32;
  const listVersion = readU64BE(certBytes, o); o += 8;
  const issuedAtMs = readI64BE(certBytes, o); o += 8;
  const expiresAtMs = readI64BE(certBytes, o);
  return {
    serverIdBytes, userId, deviceId, identityKey32, listVersion, issuedAtMs, expiresAtMs,
    body: certBytes.slice(0, SENDER_CERT_BODY_LENGTH),
    signature: certBytes.slice(SENDER_CERT_BODY_LENGTH, SENDER_CERT_TOTAL_LENGTH),
  };
}

export function verifySenderCertificate(params: {
  certBytes: Uint8Array;
  pinnedCertPublicKey: Uint8Array;
  expectedServerId: string;
  nowMs?: number;
  clockSkewMs?: number;
}): ParsedSenderCertificate {
  const parsed = parseSenderCertificate(params.certBytes);
  if (params.pinnedCertPublicKey.length !== 32) {
    throw new SealedSenderError("BAD_CERT_SIGNATURE", "Pinned sender-cert public key must be 32 bytes");
  }
  let ok = false;
  try { ok = ed25519.verify(parsed.signature, parsed.body, params.pinnedCertPublicKey); } catch { ok = false; }
  if (!ok) throw new SealedSenderError("BAD_CERT_SIGNATURE", "Sender certificate signature invalid");
  if (!bytesEqual(parsed.serverIdBytes, resolveServerIdBytes(params.expectedServerId))) {
    throw new SealedSenderError("CERT_WRONG_SERVER", "Sender certificate serverId does not match active profile");
  }
  const now = params.nowMs ?? Date.now();
  const skew = params.clockSkewMs ?? DEFAULT_CERT_CLOCK_SKEW_MS;
  if (parsed.issuedAtMs > now + skew) {
    throw new SealedSenderError("CERT_NOT_YET_VALID", "Sender certificate issuedAt is in the future");
  }
  if (parsed.expiresAtMs < now - skew) {
    throw new SealedSenderError("CERT_EXPIRED", "Sender certificate has expired");
  }
  return parsed;
}

export function generateDeliveryAccessKey(): Uint8Array {
  return randomBytes(DELIVERY_ACCESS_KEY_BYTES);
}

export function hashDeliveryAccessKey(rawKey: Uint8Array): Uint8Array {
  if (rawKey.length !== DELIVERY_ACCESS_KEY_BYTES) {
    throw new Error("Delivery access key must be 16 bytes, got " + rawKey.length);
  }
  return sha256(concatBytes(DELIVERY_DOMAIN_BYTES, rawKey));
}

function padToBucket(plain: Uint8Array, bucket = SEALED_PADDING_BUCKET_BYTES): Uint8Array {
  const paddedLen = Math.max(bucket, Math.ceil(plain.length / bucket) * bucket);
  if (paddedLen === plain.length) return plain;
  const out = new Uint8Array(paddedLen);
  out.set(plain, 0);
  return out;
}

export function sealEnvelope(params: {
  serverId: string;
  recipientDeviceId: string;
  recipientIdentityKey: Uint8Array;
  senderCertBytes: Uint8Array;
  innerMessageType: number;
  signalCiphertext: Uint8Array;
}): Uint8Array {
  const recipientPub32 = normalizeIdentityKey32(params.recipientIdentityKey);
  const serverId16 = resolveServerIdBytes(params.serverId);
  const recipientDev16 = uuidToBytes(params.recipientDeviceId);
  const ephPriv = x25519.utils.randomPrivateKey();
  const ephPub = x25519.getPublicKey(ephPriv);
  const shared = x25519.getSharedSecret(ephPriv, recipientPub32);
  const salt = concatBytes(ephPub, recipientPub32);
  const info = concatBytes(SEALED_DOMAIN_BYTES, serverId16, recipientDev16);
  const aesKey = hkdf(sha256, shared, salt, info, 32);
  const nonce = randomBytes(12);
  const aad = concatBytes(SEALED_DOMAIN_BYTES, recipientDev16);
  const certLen = params.senderCertBytes.length;
  const ctLen = params.signalCiphertext.length;
  const unpadded = new Uint8Array(1 + 2 + certLen + 1 + 4 + ctLen);
  const dv = new DataView(unpadded.buffer);
  let o = 0;
  unpadded[o++] = SEALED_ENVELOPE_VERSION;
  dv.setUint16(o, certLen, false); o += 2;
  unpadded.set(params.senderCertBytes, o); o += certLen;
  unpadded[o++] = params.innerMessageType & 0xff;
  dv.setUint32(o, ctLen, false); o += 4;
  unpadded.set(params.signalCiphertext, o);
  const padded = padToBucket(unpadded, SEALED_PADDING_BUCKET_BYTES);
  const encrypted = gcm(aesKey, nonce, aad).encrypt(padded);
  return concatBytes(new Uint8Array([SEALED_ENVELOPE_VERSION]), ephPub, nonce, encrypted);
}

export interface UnsealedEnvelope {
  senderCertBytes: Uint8Array;
  innerMessageType: number;
  signalCiphertext: Uint8Array;
}

export function unsealEnvelope(params: {
  sealedBytes: Uint8Array;
  serverId: string;
  recipientDeviceId: string;
  recipientIdentityPrivateKey: Uint8Array;
  recipientIdentityPublicKey: Uint8Array;
}): UnsealedEnvelope {
  const { sealedBytes } = params;
  if (sealedBytes.length < 61) {
    throw new SealedSenderError("BAD_SEALED_FORMAT", "Sealed envelope too short");
  }
  if (sealedBytes[0] !== SEALED_ENVELOPE_VERSION) {
    throw new SealedSenderError("BAD_SEALED_FORMAT", "Unsupported sealed envelope version " + sealedBytes[0]);
  }
  if (params.recipientIdentityPrivateKey.length !== 32) {
    throw new SealedSenderError("UNSEAL_FAILED", "Recipient identity private key must be 32 bytes");
  }
  const recipientPub32 = normalizeIdentityKey32(params.recipientIdentityPublicKey);
  const serverId16 = resolveServerIdBytes(params.serverId);
  const recipientDev16 = uuidToBytes(params.recipientDeviceId);
  const ephPub = sealedBytes.slice(1, 33);
  const nonce = sealedBytes.slice(33, 45);
  const ciphertext = sealedBytes.slice(45);
  let padded: Uint8Array;
  try {
    const shared = x25519.getSharedSecret(params.recipientIdentityPrivateKey, ephPub);
    const salt = concatBytes(ephPub, recipientPub32);
    const info = concatBytes(SEALED_DOMAIN_BYTES, serverId16, recipientDev16);
    const aesKey = hkdf(sha256, shared, salt, info, 32);
    const aad = concatBytes(SEALED_DOMAIN_BYTES, recipientDev16);
    padded = gcm(aesKey, nonce, aad).decrypt(ciphertext);
  } catch {
    throw new SealedSenderError("UNSEAL_FAILED", "Failed to decrypt sealed envelope");
  }
  if (padded.length < 8 || padded[0] !== SEALED_ENVELOPE_VERSION) {
    throw new SealedSenderError("BAD_SEALED_FORMAT", "Corrupt inner sealed envelope header");
  }
  const dv = new DataView(padded.buffer, padded.byteOffset, padded.byteLength);
  let o = 1;
  const certLen = dv.getUint16(o, false); o += 2;
  if (o + certLen + 5 > padded.length) {
    throw new SealedSenderError("BAD_SEALED_FORMAT", "Truncated sender certificate in sealed envelope");
  }
  const senderCertBytes = padded.slice(o, o + certLen); o += certLen;
  const innerMessageType = padded[o++]!;
  const ctLen = dv.getUint32(o, false); o += 4;
  if (o + ctLen > padded.length) {
    throw new SealedSenderError("BAD_SEALED_FORMAT", "Truncated inner ciphertext in sealed envelope");
  }
  const signalCiphertext = padded.slice(o, o + ctLen);
  return { senderCertBytes, innerMessageType, signalCiphertext };
}
