/**
 * Phase 3 round 1b — full chat-history transfer to another own device: wire formats and crypto.
 *
 * Who talks: two ACTIVE devices of the same account, over their direct Signal session (control
 * messages "gdot.own.hist_*.v1"). The bulk data goes through the server as opaque encrypted
 * segments (/v1/history-blobs) that only the two phones can open.
 *
 * Proof that the phones are together (Arian, Dec 16 2026): the RECEIVING phone shows a fresh QR
 *   gdot-hist:v1:<transferId>:<receiverDeviceId>:<receiverEphX25519Pub>:<oneTimeSecret>
 * and the SENDING phone scans it (plus the app PIN). The one-time secret never leaves the two
 * phones except through the camera: it is mixed into the key derivation (HKDF salt) and proves
 * the sender saw the QR (HMAC over the transcript), so a relay without the QR cannot take part.
 * Both sides sign the transcript with their hardware device-signing key (DSK), which the other
 * side checks against the verified, MIK-pinned device list.
 */
import { x25519 } from "@noble/curves/ed25519.js";

import {
  aes256GcmDecrypt,
  aes256GcmEncrypt,
  fastHkdfSha256,
  fastHmacSha256,
  createFastSha256,
  fastSha256,
  secureRandomBytes,
} from "@/lib/crypto/fast-crypto";

import { randomUUID } from "@/lib/crypto/random-id";
import { base64ToBytes, base64UrlToBytes, bytesToBase64, bytesToBase64Url } from "@/lib/crypto/encoding";
import { bytesEqual, concatBytes, utf8, uuidToBytes, zeroize } from "@/lib/identity/bytes";
import { isOtherServerTag, OTHER_SERVER_QR_TEXT, qrTagFor, splitVersionedQr } from "@/lib/servers/qr-binding";

export const HIST_QR_PREFIX = "gdot-hist:v1:";
/** Round 4: "gdot-hist:v2:{server tag}:{v1 fields}". */
export const HIST_QR_PREFIX_V2 = "gdot-hist:v2:";
export const HIST_KEY_TYPE = "gdot.own.hist_key.v1";
export const HIST_ACCEPT_TYPE = "gdot.own.hist_accept.v1";
export const HIST_SEGMENT_TYPE = "gdot.own.hist_segment.v1";
export const HIST_ACK_TYPE = "gdot.own.hist_ack.v1";
export const HIST_DONE_TYPE = "gdot.own.hist_done.v1";
export const HIST_RESULT_TYPE = "gdot.own.hist_result.v1";
export const HIST_CANCEL_TYPE = "gdot.own.hist_cancel.v1";

/** A QR is valid this long on the receiving phone (then a new one must be shown). */
export const HIST_QR_TTL_MS = 10 * 60 * 1000;
/** Plaintext bytes per encrypted chunk (fixed size: the last chunk of a segment is padded). */
export const HIST_CHUNK_BYTES = 256 * 1024;
/** Chunks per segment (one server blob): 32 × 256 KiB = 8 MiB. */
export const HIST_CHUNKS_PER_SEGMENT = 32;
/** "Last 30 days" media mode. */
export const HIST_RECENT_MEDIA_MS = 30 * 86_400_000;
export const GCM_TAG_BYTES = 16;

export type MediaMode = "all" | "recent" | "previews";
export const MEDIA_MODES: readonly MediaMode[] = ["all", "recent", "previews"];
const MEDIA_MODE_CODE: Record<MediaMode, number> = { all: 1, recent: 2, previews: 3 };

export class HistoryTransferError extends Error {
  constructor(
    readonly code:
      | "BAD_QR"
      | "QR_EXPIRED"
      | "BAD_MESSAGE"
      | "BAD_SIGNATURE"
      | "BAD_PROOF"
      | "NOT_ACTIVE"
      | "SAME_DEVICE"
      | "BUSY"
      | "NO_SPACE"
      | "CHUNK_AUTH"
      | "DIGEST_MISMATCH"
      | "CANCELLED"
      | "TIMEOUT",
    message: string,
  ) {
    super(message);
    this.name = "HistoryTransferError";
  }
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export function isUuid(v: unknown): v is string {
  return typeof v === "string" && UUID_RE.test(v);
}

function u32(n: number): Uint8Array {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setUint32(0, n >>> 0);
  return b;
}

// ---------- QR ----------

export type HistoryQr = { transferId: string; deviceId: string; ephPub: Uint8Array; secret: Uint8Array };

/** The receiving phone: a fresh one-time QR (keep ephPriv and secret in memory only; wipe after use). */
export function createHistoryQr(deviceId: string, transferId: string = randomUUID(), serverId?: string | null): {
  qr: HistoryQr;
  text: string;
  ephPriv: Uint8Array;
} {
  if (!isUuid(deviceId) || !isUuid(transferId)) throw new HistoryTransferError("BAD_QR", "bad ids");
  const ephPriv = x25519.utils.randomSecretKey();
  const ephPub = x25519.getPublicKey(ephPriv);
  const secret = secureRandomBytes(32);
  const qr = { transferId, deviceId, ephPub, secret };
  return { qr, text: encodeHistoryQr(qr, serverId), ephPriv };
}

export function encodeHistoryQr(q: HistoryQr, serverId?: string | null): string {
  const body = [q.transferId, q.deviceId, bytesToBase64Url(q.ephPub), bytesToBase64Url(q.secret)].join(":");
  const tag = qrTagFor(serverId);
  return tag ? HIST_QR_PREFIX_V2 + tag + ":" + body : HIST_QR_PREFIX + body;
}

export function parseHistoryQr(text: string, serverId?: string | null): HistoryQr {
  const t = text.trim();
  const v = splitVersionedQr(t, "gdot-hist");
  if (!v) throw new HistoryTransferError("BAD_QR", "This is not a chat-history QR code.");
  if (isOtherServerTag(v.tag, serverId)) throw new HistoryTransferError("BAD_QR", OTHER_SERVER_QR_TEXT);
  const parts = v.body.split(":");
  if (parts.length !== 4) throw new HistoryTransferError("BAD_QR", "This chat-history QR code is damaged.");
  const [transferId, deviceId, pub, sec] = parts as [string, string, string, string];
  if (!isUuid(transferId) || !isUuid(deviceId)) throw new HistoryTransferError("BAD_QR", "This chat-history QR code is damaged.");
  let ephPub: Uint8Array;
  let secret: Uint8Array;
  try {
    ephPub = base64UrlToBytes(pub);
    secret = base64UrlToBytes(sec);
  } catch {
    throw new HistoryTransferError("BAD_QR", "This chat-history QR code is damaged.");
  }
  if (ephPub.length !== 32 || secret.length !== 32) throw new HistoryTransferError("BAD_QR", "This chat-history QR code is damaged.");
  return { transferId, deviceId, ephPub, secret };
}

// ---------- transcript, keys, proof, signatures ----------

export type TranscriptFields = {
  transferId: string;
  sourceDeviceId: string;
  targetDeviceId: string;
  sourceEphPub: Uint8Array;
  targetEphPub: Uint8Array;
  salt: Uint8Array;
  listVersion: number;
  mediaMode: MediaMode;
};

/** Everything both phones agreed on, in one fixed byte layout. */
export function historyTranscript(f: TranscriptFields): Uint8Array {
  if (f.sourceEphPub.length !== 32 || f.targetEphPub.length !== 32 || f.salt.length !== 32) {
    throw new HistoryTransferError("BAD_MESSAGE", "bad key sizes");
  }
  return concatBytes(
    utf8("gdot/history/transcript/v1"),
    uuidToBytes(f.transferId),
    uuidToBytes(f.sourceDeviceId),
    uuidToBytes(f.targetDeviceId),
    f.sourceEphPub,
    f.targetEphPub,
    f.salt,
    u32(f.listVersion),
    new Uint8Array([MEDIA_MODE_CODE[f.mediaMode]]),
  );
}

export function sigMessage(role: "source" | "target", transcript: Uint8Array): Uint8Array {
  return concatBytes(utf8(role === "source" ? "gdot/history/sig/source/v1" : "gdot/history/sig/target/v1"), fastSha256(transcript));
}

/** Proof that the sending phone saw the QR: HMAC(key from the QR secret, transcript). */
export function historyProof(qrSecret: Uint8Array, salt: Uint8Array, transcript: Uint8Array): Uint8Array {
  const k = fastHkdfSha256(qrSecret, salt, utf8("gdot/history/proof/v1"), 32);
  try {
    return fastHmacSha256(k, transcript);
  } finally {
    zeroize(k);
  }
}

/**
 * Root key of one transfer: X25519(ephemeral, ephemeral) with the QR secret mixed into the HKDF
 * salt and the transcript hash in the info.
 */
export function historyRootKey(shared: Uint8Array, qrSecret: Uint8Array, salt: Uint8Array, transcript: Uint8Array): Uint8Array {
  const hSalt = fastSha256(concatBytes(utf8("gdot/history/qr/v1"), qrSecret, salt));
  return fastHkdfSha256(shared, hSalt, concatBytes(utf8("gdot/history/root/v1"), fastSha256(transcript)), 32);
}

/** The sending phone after scanning: its ephemeral key, salt, root key, proof (secret NOT wiped here). */
export function sourceKeyAgreement(qr: HistoryQr, f: Omit<TranscriptFields, "sourceEphPub" | "targetEphPub" | "salt" | "transferId" | "targetDeviceId">): {
  transcript: Uint8Array;
  sourceEphPub: Uint8Array;
  salt: Uint8Array;
  root: Uint8Array;
  proof: Uint8Array;
} {
  const priv = x25519.utils.randomSecretKey();
  const salt = secureRandomBytes(32);
  try {
    const sourceEphPub = x25519.getPublicKey(priv);
    const transcript = historyTranscript({ ...f, transferId: qr.transferId, targetDeviceId: qr.deviceId, sourceEphPub, targetEphPub: qr.ephPub, salt });
    const shared = x25519.getSharedSecret(priv, qr.ephPub);
    const root = historyRootKey(shared, qr.secret, salt, transcript);
    const proof = historyProof(qr.secret, salt, transcript);
    zeroize(shared);
    return { transcript, sourceEphPub, salt, root, proof };
  } finally {
    zeroize(priv);
  }
}

/** The receiving phone: checks the proof and derives the same root (caller wipes ephPriv + secret). */
export function targetKeyAgreement(
  ephPriv: Uint8Array,
  qrSecret: Uint8Array,
  transcript: Uint8Array,
  sourceEphPub: Uint8Array,
  salt: Uint8Array,
  proof: Uint8Array,
): Uint8Array {
  const expected = historyProof(qrSecret, salt, transcript);
  if (!bytesEqual(expected, proof)) throw new HistoryTransferError("BAD_PROOF", "The other phone did not scan this QR code.");
  const shared = x25519.getSharedSecret(ephPriv, sourceEphPub);
  try {
    return historyRootKey(shared, qrSecret, salt, transcript);
  } finally {
    zeroize(shared);
  }
}

export function segmentKey(root: Uint8Array, seg: number): Uint8Array {
  return fastHkdfSha256(root, new Uint8Array(0), concatBytes(utf8("gdot/history/seg/v1"), u32(seg)), 32);
}

function chunkAad(transferId: string, seg: number, index: number, count: number): Uint8Array {
  return concatBytes(utf8("gdot/history/chunk/v1"), uuidToBytes(transferId), u32(seg), u32(index), u32(count));
}

function chunkNonce(seg: number, index: number): Uint8Array {
  return concatBytes(u32(seg), u32(index), u32(0));
}

/** AES-256-GCM; position (segment, index, count) is in the nonce and AAD, so chunks cannot move. */
export function sealChunk(key: Uint8Array, transferId: string, seg: number, index: number, count: number, plain: Uint8Array): Uint8Array {
  return aes256GcmEncrypt(key, chunkNonce(seg, index), plain, chunkAad(transferId, seg, index, count));
}

export function openChunk(key: Uint8Array, transferId: string, seg: number, index: number, count: number, ct: Uint8Array): Uint8Array {
  try {
    return aes256GcmDecrypt(key, chunkNonce(seg, index), ct, chunkAad(transferId, seg, index, count));
  } catch {
    throw new HistoryTransferError("CHUNK_AUTH", "A history chunk failed its integrity check.");
  }
}

/** Signed by the sender at the end: exactly which segments (and their plaintext digests) make up the history. */
export function doneMessage(transferId: string, segs: readonly { seg: number; digest: Uint8Array }[]): Uint8Array {
  const parts: Uint8Array[] = [utf8("gdot/history/done/v1"), uuidToBytes(transferId), u32(segs.length)];
  for (const s of segs) parts.push(u32(s.seg), s.digest);
  return fastSha256(concatBytes(...parts));
}

export function segmentDigest(plainChunks: readonly Uint8Array[]): Uint8Array {
  const h = createFastSha256();
  for (const c of plainChunks) h.update(c);
  return h.digest();
}

// ---------- control messages ----------

export type HistKeyMsg = {
  t: typeof HIST_KEY_TYPE;
  tid: string;
  /** The device this is for (must equal the receiver). */
  dst: string;
  eph: string;
  salt: string;
  lv: number;
  mode: MediaMode;
  sig: string;
  proof: string;
  /** Rough size of everything that will be sent (disk-space check on the receiver). */
  est: number;
};
export type HistAcceptMsg = { t: typeof HIST_ACCEPT_TYPE; tid: string; sig: string };
export type HistSegmentMsg = { t: typeof HIST_SEGMENT_TYPE; tid: string; seg: number; blob: string; size: number; chunks: number; psz: number; digest: string };
export type HistAckMsg = { t: typeof HIST_ACK_TYPE; tid: string; seg: number; digest?: string; resume?: boolean };
export type HistDoneMsg = { t: typeof HIST_DONE_TYPE; tid: string; segs: { seg: number; digest: string }[]; sig: string };
export type HistResultMsg = { t: typeof HIST_RESULT_TYPE; tid: string; ok: boolean; messages?: number; error?: string };
export type HistCancelMsg = { t: typeof HIST_CANCEL_TYPE; tid: string; reason: string };
export type HistMsg = HistKeyMsg | HistAcceptMsg | HistSegmentMsg | HistAckMsg | HistDoneMsg | HistResultMsg | HistCancelMsg;

const isInt = (v: unknown, min = 0, max = 2 ** 31 - 1): v is number => typeof v === "number" && Number.isInteger(v) && v >= min && v <= max;
const isB64 = (v: unknown, len?: number): v is string => {
  if (typeof v !== "string" || v.length > 4096) return false;
  try {
    const b = base64ToBytes(v);
    return len === undefined || b.length === len;
  } catch {
    return false;
  }
};

/** Strict parser: anything that is not exactly one of our messages returns null. */
export function parseHistMsg(plaintext: string): HistMsg | null {
  if (!plaintext.startsWith("{") || !plaintext.includes("gdot.own.hist_")) return null;
  let m: Record<string, unknown>;
  try {
    m = JSON.parse(plaintext) as Record<string, unknown>;
  } catch {
    return null;
  }
  if (!m || typeof m !== "object" || !isUuid(m.tid)) return null;
  switch (m.t) {
    case HIST_KEY_TYPE:
      return isUuid(m.dst) && isB64(m.eph, 32) && isB64(m.salt, 32) && isInt(m.lv, 1) && MEDIA_MODES.includes(m.mode as MediaMode) && isB64(m.sig) && isB64(m.proof, 32) && isInt(m.est, 0, Number.MAX_SAFE_INTEGER)
        ? (m as HistKeyMsg)
        : null;
    case HIST_ACCEPT_TYPE:
      return isB64(m.sig) ? (m as HistAcceptMsg) : null;
    case HIST_SEGMENT_TYPE:
      return isInt(m.seg) && isUuid(m.blob) && isInt(m.size, 1, Number.MAX_SAFE_INTEGER) && isInt(m.chunks, 1, 100_000) && isInt(m.psz, 1) && isB64(m.digest, 32) ? (m as HistSegmentMsg) : null;
    case HIST_ACK_TYPE:
      return isInt(m.seg, -1) && (m.digest === undefined || isB64(m.digest, 32)) && (m.resume === undefined || typeof m.resume === "boolean") ? (m as HistAckMsg) : null;
    case HIST_DONE_TYPE:
      return Array.isArray(m.segs) && m.segs.length <= 1_000_000 && m.segs.every((s: unknown) => !!s && typeof s === "object" && isInt((s as { seg: unknown }).seg) && isB64((s as { digest: unknown }).digest, 32)) && isB64(m.sig)
        ? (m as HistDoneMsg)
        : null;
    case HIST_RESULT_TYPE:
      return typeof m.ok === "boolean" && (m.messages === undefined || isInt(m.messages, 0, Number.MAX_SAFE_INTEGER)) && (m.error === undefined || (typeof m.error === "string" && m.error.length <= 200)) ? (m as HistResultMsg) : null;
    case HIST_CANCEL_TYPE:
      return typeof m.reason === "string" && m.reason.length <= 200 ? (m as HistCancelMsg) : null;
    default:
      return null;
  }
}

export { base64ToBytes, bytesToBase64 };
