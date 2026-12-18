import { gcm } from "@noble/ciphers/aes.js";
import { hkdf } from "@noble/hashes/hkdf.js";
import { hmac } from "@noble/hashes/hmac.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { randomBytes } from "@noble/hashes/utils.js";

import type { MeshEnvelope } from "./mesh-types";

export const MESH_ENVELOPE_VERSION = 1;
export const MESH_ENVELOPE_HEADER_BYTES = 52;
export const MESH_ENVELOPE_ID_BYTES = 16;
export const MESH_ROUTING_TAG_BYTES = 8;
export const MESH_POW_NONCE_BYTES = 8;
export const DEFAULT_MAX_HOPS = 4;
export const DEFAULT_TTL_SECONDS = 86_400; // 24 hours
export const MESH_TAG_EPOCH_SECONDS = 3_600; // 1 hour
export const DEFAULT_POW_DIFFICULTY_BITS = 12;

export const BLE_FRAME_HEADER_BYTES = 10; // packetId[4] + chunkIndex[2] + totalChunks[2] + payloadLen[2]
export const BLE_FRAME_CRC_BYTES = 4;
export const DEFAULT_BLE_MTU = 185;

const TEXT_ENCODER = new TextEncoder();
const POW_DOMAIN = TEXT_ENCODER.encode("gdot-mesh-pow-v1");
const OUTER_INFO = TEXT_ENCODER.encode("gdot-mesh-outer-v1");

function readUint64BE(view: DataView, offset: number): number {
  const hi = view.getUint32(offset, false);
  const lo = view.getUint32(offset + 4, false);
  return hi * 0x100000000 + lo;
}

function writeUint64BE(view: DataView, offset: number, value: number): void {
  if (!Number.isFinite(value) || value < 0) {
    throw new Error("Invalid uint64 value: " + String(value));
  }
  const hi = Math.floor(value / 0x100000000);
  const lo = value >>> 0;
  view.setUint32(offset, hi >>> 0, false);
  view.setUint32(offset + 4, lo, false);
}

function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a[i]! ^ b[i]!;
  }
  return diff === 0;
}

export function encodeMeshEnvelope(envelope: MeshEnvelope): Uint8Array {
  if (envelope.version !== MESH_ENVELOPE_VERSION) {
    throw new Error("Unsupported MeshEnvelope version: " + String(envelope.version));
  }
  if (envelope.envelopeId.length !== MESH_ENVELOPE_ID_BYTES) {
    throw new Error("envelopeId must be " + String(MESH_ENVELOPE_ID_BYTES) + " bytes");
  }
  if (envelope.routingTag.length !== MESH_ROUTING_TAG_BYTES) {
    throw new Error("routingTag must be " + String(MESH_ROUTING_TAG_BYTES) + " bytes");
  }
  if (envelope.powNonce.length !== MESH_POW_NONCE_BYTES) {
    throw new Error("powNonce must be " + String(MESH_POW_NONCE_BYTES) + " bytes");
  }
  if (envelope.hopCount < 0 || envelope.hopCount > 255) {
    throw new Error("Invalid hopCount: " + String(envelope.hopCount));
  }
  if (envelope.maxHops < 1 || envelope.maxHops > 255) {
    throw new Error("Invalid maxHops: " + String(envelope.maxHops));
  }

  const out = new Uint8Array(MESH_ENVELOPE_HEADER_BYTES + envelope.payload.length);
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);

  view.setUint8(0, envelope.version);
  view.setUint8(1, envelope.flags & 0xff);
  view.setUint8(2, envelope.hopCount & 0xff);
  view.setUint8(3, envelope.maxHops & 0xff);
  view.setUint32(4, envelope.ttlSeconds >>> 0, false);
  writeUint64BE(view, 8, Math.floor(envelope.createdAt));

  out.set(envelope.envelopeId, 16);
  out.set(envelope.routingTag, 32);
  out.set(envelope.powNonce, 40);
  view.setUint32(48, envelope.payload.length >>> 0, false);
  out.set(envelope.payload, MESH_ENVELOPE_HEADER_BYTES);

  return out;
}

export function decodeMeshEnvelope(bytes: Uint8Array): MeshEnvelope {
  if (bytes.length < MESH_ENVELOPE_HEADER_BYTES) {
    throw new Error(
      "MeshEnvelope truncated: expected at least " +
        String(MESH_ENVELOPE_HEADER_BYTES) +
        " bytes, got " +
        String(bytes.length),
    );
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const version = view.getUint8(0);
  if (version !== MESH_ENVELOPE_VERSION) {
    throw new Error("Unsupported MeshEnvelope version: " + String(version));
  }
  const flags = view.getUint8(1);
  const hopCount = view.getUint8(2);
  const maxHops = view.getUint8(3);
  if (maxHops < 1) {
    throw new Error("Invalid maxHops: " + String(maxHops));
  }
  const ttlSeconds = view.getUint32(4, false);
  const createdAt = readUint64BE(view, 8);
  const envelopeId = bytes.slice(16, 32);
  const routingTag = bytes.slice(32, 40);
  const powNonce = bytes.slice(40, 48);
  const payloadLength = view.getUint32(48, false);

  if (bytes.length !== MESH_ENVELOPE_HEADER_BYTES + payloadLength) {
    throw new Error(
      "MeshEnvelope payload length mismatch: header declares " +
        String(payloadLength) +
        ", actual " +
        String(bytes.length - MESH_ENVELOPE_HEADER_BYTES),
    );
  }

  const payload = bytes.slice(MESH_ENVELOPE_HEADER_BYTES);
  return {
    version,
    flags,
    hopCount,
    maxHops,
    ttlSeconds,
    createdAt,
    envelopeId,
    routingTag,
    powNonce,
    payload,
  };
}

export function isMeshEnvelopeExpired(
  envelope: Pick<MeshEnvelope, "createdAt" | "ttlSeconds">,
  nowSeconds: number = Math.floor(Date.now() / 1000),
): boolean {
  return nowSeconds > envelope.createdAt + envelope.ttlSeconds;
}

export function canRelayMeshEnvelope(
  envelope: Pick<MeshEnvelope, "hopCount" | "maxHops" | "createdAt" | "ttlSeconds">,
  nowSeconds: number = Math.floor(Date.now() / 1000),
): boolean {
  if (isMeshEnvelopeExpired(envelope, nowSeconds)) return false;
  return envelope.hopCount < envelope.maxHops;
}

export function incrementEnvelopeHop(envelope: MeshEnvelope): MeshEnvelope {
  if (envelope.hopCount >= envelope.maxHops) {
    throw new Error(
      "Cannot relay envelope: hopCount (" +
        String(envelope.hopCount) +
        ") reached maxHops (" +
        String(envelope.maxHops) +
        ")",
    );
  }
  return {
    ...envelope,
    hopCount: envelope.hopCount + 1,
  };
}

/**
 * Computes an 8-byte hourly rotating HMAC-SHA256 routing tag derived from
 * a shared contact or group secret. Intermediate relays see opaque bytes that
 * rotate every hour and cannot link packets across hours.
 */
export function computeRoutingTag(
  sharedSecret: Uint8Array,
  timestampSeconds: number = Math.floor(Date.now() / 1000),
): Uint8Array {
  if (sharedSecret.length === 0) {
    throw new Error("sharedSecret must not be empty");
  }
  const epoch = Math.floor(timestampSeconds / MESH_TAG_EPOCH_SECONDS);
  const msg = TEXT_ENCODER.encode("gdot-mesh-tag-v1:" + String(epoch));
  const mac = hmac(sha256, sharedSecret, msg);
  return mac.slice(0, MESH_ROUTING_TAG_BYTES);
}

/**
 * Checks whether a received 8-byte routing tag matches a shared secret within
 * a configurable clock-skew window (default skewHours = 1 -> 3-hour window:
 * previous hour, current hour, next hour).
 */
export function matchesRoutingTag(
  tag: Uint8Array,
  sharedSecret: Uint8Array,
  nowSeconds: number = Math.floor(Date.now() / 1000),
  skewHours = 1,
): boolean {
  if (tag.length !== MESH_ROUTING_TAG_BYTES) return false;
  let matched = false;
  for (let delta = -skewHours; delta <= skewHours; delta++) {
    const candidate = computeRoutingTag(
      sharedSecret,
      nowSeconds + delta * MESH_TAG_EPOCH_SECONDS,
    );
    if (constantTimeEqual(tag, candidate)) {
      matched = true;
    }
  }
  return matched;
}

function buildOuterAad(
  version: number,
  flags: number,
  envelopeId: Uint8Array,
  routingTag: Uint8Array,
): Uint8Array {
  const aad = new Uint8Array(2 + envelopeId.length + routingTag.length);
  aad[0] = version & 0xff;
  aad[1] = flags & 0xff;
  aad.set(envelopeId, 2);
  aad.set(routingTag, 2 + envelopeId.length);
  return aad;
}

/**
 * Wraps the inner payload (e.g. libsignal ciphertext or media chunk) in an
 * outer AES-256-GCM layer keyed from the shared contact/group secret so relay
 * phones cannot inspect inner headers or correlate ciphertexts.
 * Output format: nonce[12] || ciphertext_with_tag.
 */
export function sealMeshOuterPayload(
  sharedSecret: Uint8Array,
  envelopeId: Uint8Array,
  routingTag: Uint8Array,
  flags: number,
  plaintext: Uint8Array,
  version: number = MESH_ENVELOPE_VERSION,
): Uint8Array {
  const key = hkdf(sha256, sharedSecret, envelopeId, OUTER_INFO, 32);
  const nonce = randomBytes(12);
  const aad = buildOuterAad(version, flags, envelopeId, routingTag);
  const cipher = gcm(key, nonce, aad);
  const ciphertext = cipher.encrypt(plaintext);
  const out = new Uint8Array(12 + ciphertext.length);
  out.set(nonce, 0);
  out.set(ciphertext, 12);
  return out;
}

export function openMeshOuterPayload(
  sharedSecret: Uint8Array,
  envelopeId: Uint8Array,
  routingTag: Uint8Array,
  flags: number,
  sealed: Uint8Array,
  version: number = MESH_ENVELOPE_VERSION,
): Uint8Array {
  if (sealed.length < 12 + 16) {
    throw new Error("Sealed mesh outer payload is too short");
  }
  const key = hkdf(sha256, sharedSecret, envelopeId, OUTER_INFO, 32);
  const nonce = sealed.slice(0, 12);
  const ciphertext = sealed.slice(12);
  const aad = buildOuterAad(version, flags, envelopeId, routingTag);
  const cipher = gcm(key, nonce, aad);
  return cipher.decrypt(ciphertext);
}

function buildPowPrefix(
  envelope: Pick<MeshEnvelope, "envelopeId" | "routingTag" | "createdAt" | "payload">,
): Uint8Array {
  const payloadHash = sha256(envelope.payload);
  const buf = new Uint8Array(
    POW_DOMAIN.length +
      MESH_ENVELOPE_ID_BYTES +
      MESH_ROUTING_TAG_BYTES +
      8 +
      payloadHash.length +
      MESH_POW_NONCE_BYTES,
  );
  let offset = 0;
  buf.set(POW_DOMAIN, offset);
  offset += POW_DOMAIN.length;
  buf.set(envelope.envelopeId, offset);
  offset += MESH_ENVELOPE_ID_BYTES;
  buf.set(envelope.routingTag, offset);
  offset += MESH_ROUTING_TAG_BYTES;
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  writeUint64BE(view, offset, Math.floor(envelope.createdAt));
  offset += 8;
  buf.set(payloadHash, offset);
  return buf;
}

export function hasLeadingZeroBits(hash: Uint8Array, bits: number): boolean {
  if (bits <= 0) return true;
  const fullBytes = Math.floor(bits / 8);
  const remBits = bits % 8;
  if (fullBytes > hash.length) return false;
  for (let i = 0; i < fullBytes; i++) {
    if (hash[i] !== 0) return false;
  }
  if (remBits > 0) {
    const mask = 0xff << (8 - remBits);
    if ((hash[fullBytes]! & mask) !== 0) return false;
  }
  return true;
}

/**
 * Computes an 8-byte hashcash proof-of-work nonce for anti-spam protection.
 */
export function computeMeshPowNonce(
  envelope: Pick<MeshEnvelope, "envelopeId" | "routingTag" | "createdAt" | "payload">,
  difficultyBits: number = DEFAULT_POW_DIFFICULTY_BITS,
  maxIterations = 10_000_000,
): Uint8Array {
  const buf = buildPowPrefix(envelope);
  const nonceOffset = buf.length - MESH_POW_NONCE_BYTES;
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);

  const seed = randomBytes(4);
  buf.set(seed, nonceOffset);

  for (let counter = 0; counter < maxIterations; counter++) {
    view.setUint32(nonceOffset + 4, counter >>> 0, false);
    const digest = sha256(buf);
    if (hasLeadingZeroBits(digest, difficultyBits)) {
      return buf.slice(nonceOffset);
    }
  }
  throw new Error("Failed to find mesh PoW nonce within " + String(maxIterations) + " iterations");
}

export function verifyMeshPow(
  envelope: Pick<MeshEnvelope, "envelopeId" | "routingTag" | "createdAt" | "payload" | "powNonce">,
  difficultyBits: number = DEFAULT_POW_DIFFICULTY_BITS,
): boolean {
  if (envelope.powNonce.length !== MESH_POW_NONCE_BYTES) return false;
  const buf = buildPowPrefix(envelope);
  const nonceOffset = buf.length - MESH_POW_NONCE_BYTES;
  buf.set(envelope.powNonce, nonceOffset);
  const digest = sha256(buf);
  return hasLeadingZeroBits(digest, difficultyBits);
}

export function createMeshEnvelope(params: {
  flags: number;
  sharedSecret: Uint8Array;
  innerPayload: Uint8Array;
  maxHops?: number;
  ttlSeconds?: number;
  createdAt?: number;
  difficultyBits?: number;
}): MeshEnvelope {
  const createdAt = params.createdAt ?? Math.floor(Date.now() / 1000);
  const envelopeId = randomBytes(MESH_ENVELOPE_ID_BYTES);
  const routingTag = computeRoutingTag(params.sharedSecret, createdAt);
  const payload = sealMeshOuterPayload(
    params.sharedSecret,
    envelopeId,
    routingTag,
    params.flags,
    params.innerPayload,
    MESH_ENVELOPE_VERSION,
  );
  const base = {
    version: MESH_ENVELOPE_VERSION,
    flags: params.flags,
    hopCount: 0,
    maxHops: params.maxHops ?? DEFAULT_MAX_HOPS,
    ttlSeconds: params.ttlSeconds ?? DEFAULT_TTL_SECONDS,
    createdAt,
    envelopeId,
    routingTag,
    payload,
  };
  const powNonce = computeMeshPowNonce(
    base,
    params.difficultyBits ?? DEFAULT_POW_DIFFICULTY_BITS,
  );
  return { ...base, powNonce };
}

// --- CRC-32 (IEEE 802.3 polynomial 0xEDB88320) ---

const CRC32_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
  let c = i;
  for (let k = 0; k < 8; k++) {
    c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  CRC32_TABLE[i] = c >>> 0;
}

export function crc32(data: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < data.length; i++) {
    crc = CRC32_TABLE[(crc ^ data[i]!) & 0xff]! ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/**
 * Splits a binary packet into BLE GATT MTU-sized frames with a 10-byte header
 * and trailing 4-byte CRC-32 checksum.
 */
export function fragmentBlePacket(
  packet: Uint8Array,
  mtu: number = DEFAULT_BLE_MTU,
  packetId: Uint8Array = randomBytes(4),
): Uint8Array[] {
  if (packetId.length !== 4) {
    throw new Error("BLE packetId must be 4 bytes");
  }
  const attPayloadLimit = Math.max(20, mtu - 3);
  const maxChunkData = attPayloadLimit - BLE_FRAME_HEADER_BYTES - BLE_FRAME_CRC_BYTES;
  if (maxChunkData < 1) {
    throw new Error("BLE MTU too small (" + String(mtu) + "): cannot fit frame header and CRC");
  }

  const totalChunks = Math.max(1, Math.ceil(packet.length / maxChunkData));
  if (totalChunks > 0xffff) {
    throw new Error("Packet too large for BLE framing: " + String(totalChunks) + " chunks");
  }

  const frames: Uint8Array[] = [];
  for (let i = 0; i < totalChunks; i++) {
    const start = i * maxChunkData;
    const end = Math.min(packet.length, start + maxChunkData);
    const slice = packet.subarray(start, end);
    const frame = new Uint8Array(BLE_FRAME_HEADER_BYTES + slice.length + BLE_FRAME_CRC_BYTES);
    const view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);

    frame.set(packetId, 0);
    view.setUint16(4, i, false);
    view.setUint16(6, totalChunks, false);
    view.setUint16(8, slice.length, false);
    frame.set(slice, BLE_FRAME_HEADER_BYTES);

    const checksum = crc32(frame.subarray(0, BLE_FRAME_HEADER_BYTES + slice.length));
    view.setUint32(BLE_FRAME_HEADER_BYTES + slice.length, checksum, false);
    frames.push(frame);
  }
  return frames;
}

interface PendingBlePacket {
  totalChunks: number;
  chunks: Map<number, Uint8Array>;
  updatedAtMs: number;
}

export class BleReassembler {
  private readonly pending = new Map<string, PendingBlePacket>();
  private readonly maxPending: number;
  private readonly timeoutMs: number;

  constructor(options?: { maxPending?: number; timeoutMs?: number }) {
    this.maxPending = options?.maxPending ?? 64;
    this.timeoutMs = options?.timeoutMs ?? 60_000;
  }

  /**
   * Pushes one BLE frame. Throws on malformed frame or CRC-32 mismatch.
   * Returns the complete reassembled packet once all chunks have arrived, or null.
   */
  pushFrame(frame: Uint8Array, nowMs: number = Date.now()): Uint8Array | null {
    this.pruneExpired(nowMs);
    if (frame.length < BLE_FRAME_HEADER_BYTES + BLE_FRAME_CRC_BYTES) {
      throw new Error("BLE frame too short");
    }

    const view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
    const chunkIndex = view.getUint16(4, false);
    const totalChunks = view.getUint16(6, false);
    const payloadLen = view.getUint16(8, false);

    if (frame.length !== BLE_FRAME_HEADER_BYTES + payloadLen + BLE_FRAME_CRC_BYTES) {
      throw new Error("BLE frame length mismatch");
    }
    if (totalChunks < 1 || chunkIndex >= totalChunks) {
      throw new Error("Invalid BLE frame chunk index " + String(chunkIndex) + "/" + String(totalChunks));
    }

    const expectedCrc = view.getUint32(BLE_FRAME_HEADER_BYTES + payloadLen, false);
    const actualCrc = crc32(frame.subarray(0, BLE_FRAME_HEADER_BYTES + payloadLen));
    if (expectedCrc !== actualCrc) {
      throw new Error("BLE frame CRC-32 mismatch");
    }

    const idHex =
      frame[0]!.toString(16).padStart(2, "0") +
      frame[1]!.toString(16).padStart(2, "0") +
      frame[2]!.toString(16).padStart(2, "0") +
      frame[3]!.toString(16).padStart(2, "0");
    let entry = this.pending.get(idHex);
    if (!entry) {
      if (this.pending.size >= this.maxPending) {
        const oldestKey = this.pending.keys().next().value;
        if (oldestKey !== undefined) {
          this.pending.delete(oldestKey);
        }
      }
      entry = { totalChunks, chunks: new Map(), updatedAtMs: nowMs };
      this.pending.set(idHex, entry);
    } else if (entry.totalChunks !== totalChunks) {
      throw new Error("BLE frame totalChunks mismatch for packetId");
    }

    entry.updatedAtMs = nowMs;
    entry.chunks.set(
      chunkIndex,
      frame.slice(BLE_FRAME_HEADER_BYTES, BLE_FRAME_HEADER_BYTES + payloadLen),
    );

    if (entry.chunks.size < entry.totalChunks) {
      return null;
    }

    let totalLen = 0;
    for (let i = 0; i < entry.totalChunks; i++) {
      const part = entry.chunks.get(i);
      if (!part) return null;
      totalLen += part.length;
    }

    const result = new Uint8Array(totalLen);
    let offset = 0;
    for (let i = 0; i < entry.totalChunks; i++) {
      const part = entry.chunks.get(i)!;
      result.set(part, offset);
      offset += part.length;
    }
    this.pending.delete(idHex);
    return result;
  }

  pruneExpired(nowMs: number = Date.now()): void {
    for (const [key, entry] of this.pending.entries()) {
      if (nowMs - entry.updatedAtMs > this.timeoutMs) {
        this.pending.delete(key);
      }
    }
  }

  get pendingCount(): number {
    return this.pending.size;
  }
}
