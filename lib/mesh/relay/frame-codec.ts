/**
 * Pure encoding, decoding, and validation helpers for mesh frames and inner payloads.
 */
import { base64ToBytes, bytesToBase64 } from "@/lib/crypto/encoding";
import { parseAckedBitmap, serializeAckedBitmap } from "../../db/mesh-relay-store";
import type { LocalMessage } from "../../db/types";
import {
  createMeshEnvelope,
  decodeMeshEnvelope,
  encodeMeshEnvelope,
  incrementEnvelopeHop,
  isMeshEnvelopeExpired,
  verifyMeshPow,
} from "../mesh-envelope";
import type { MeshEnvelope, MeshMediaAck } from "../mesh-types";
import { computeEnvelopeExpiryMs } from "./ttl-and-hops";
import {
  MEDIA_FLAGS_MASK,
  type MeshInnerReceiptPayload,
  type MeshInnerTextPayload,
} from "./types";

const TEXT_ENCODER = new TextEncoder();
const TEXT_DECODER = new TextDecoder();

export function bytesToHex(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i]!.toString(16).padStart(2, "0");
  }
  return out;
}

export function isMediaFlag(flags: number): boolean {
  return (flags & MEDIA_FLAGS_MASK) !== 0;
}

export function encodeTextInnerPayload(params: {
  kind: "direct_text" | "group_text";
  conversationId: string;
  clientMessageId: string;
  senderUserId: string;
  senderDeviceId: string;
  payloadBytes: Uint8Array;
  createdAt: number;
}): Uint8Array {
  const inner: MeshInnerTextPayload = {
    kind: params.kind,
    conversationId: params.conversationId,
    clientMessageId: params.clientMessageId,
    senderUserId: params.senderUserId,
    senderDeviceId: params.senderDeviceId,
    bodyBase64: bytesToBase64(params.payloadBytes),
    createdAt: params.createdAt,
  };
  return TEXT_ENCODER.encode(JSON.stringify(inner));
}

export function decodeTextInnerPayload(inner: Uint8Array): MeshInnerTextPayload | null {
  const parsed = JSON.parse(TEXT_DECODER.decode(inner)) as MeshInnerTextPayload;
  if (!parsed.clientMessageId || !parsed.conversationId) return null;
  return parsed;
}

export function decodeInnerBodyBytes(bodyBase64: string): Uint8Array {
  return base64ToBytes(bodyBase64);
}

export function decodeUtf8Bytes(bytes: Uint8Array): string {
  return TEXT_DECODER.decode(bytes);
}

export function encodeUtf8String(text: string): Uint8Array {
  return TEXT_ENCODER.encode(text);
}

export function encodeReceiptInnerPayload(params: {
  conversationId: string;
  clientMessageId: string;
  deliveredAt: number;
}): Uint8Array {
  const inner: MeshInnerReceiptPayload = {
    kind: "delivery_receipt",
    conversationId: params.conversationId,
    clientMessageId: params.clientMessageId,
    deliveredAt: params.deliveredAt,
  };
  return TEXT_ENCODER.encode(JSON.stringify(inner));
}

export function decodeReceiptInnerPayload(inner: Uint8Array): MeshInnerReceiptPayload {
  return JSON.parse(TEXT_DECODER.decode(inner)) as MeshInnerReceiptPayload;
}

export function buildLocalMeshMessage(
  parsed: MeshInnerTextPayload,
  plaintext: string,
): LocalMessage {
  return {
    id: `mesh-${parsed.clientMessageId}`,
    clientId: parsed.clientMessageId,
    conversationId: parsed.conversationId,
    direction: "incoming",
    kind: "text",
    plaintext,
    status: "delivered",
    senderDeviceId: parsed.senderDeviceId,
    senderUserId: parsed.senderUserId,
    createdAt: parsed.createdAt,
    deliveryTransport: "mesh",
  };
}

export function buildIncomingMediaDestUri(
  incomingMediaDir: string,
  transferId: string,
  fileName: string,
): string {
  return `${incomingMediaDir}/${transferId}-${fileName}`;
}

export function mergeAckIntoBitmap(
  existingBitmap: string,
  ack: Pick<MeshMediaAck, "highestContiguousIndex" | "receivedIndices">,
): string {
  const merged = parseAckedBitmap(existingBitmap);
  for (let i = 0; i <= ack.highestContiguousIndex; i++) merged.add(i);
  for (const i of ack.receivedIndices) merged.add(i);
  return serializeAckedBitmap(merged);
}

export type DecodeIncomingFrameResult =
  | {
      ok: true;
      envelope: MeshEnvelope;
      envelopeIdHex: string;
      expiresAtMs: number;
    }
  | {
      ok: false;
      reason: "decode_error" | "expired" | "invalid_pow";
    };

/** Pure frame decode + expiry + PoW verification step for inbound mesh packets. */
export function decodeAndValidateIncomingFrame(
  data: Uint8Array,
  nowSec: number,
  powDifficultyBits: number,
): DecodeIncomingFrameResult {
  let envelope: MeshEnvelope;
  try {
    envelope = decodeMeshEnvelope(data);
  } catch {
    return { ok: false, reason: "decode_error" };
  }
  if (isMeshEnvelopeExpired(envelope, nowSec)) {
    return { ok: false, reason: "expired" };
  }
  if (!verifyMeshPow(envelope, powDifficultyBits)) {
    return { ok: false, reason: "invalid_pow" };
  }
  return {
    ok: true,
    envelope,
    envelopeIdHex: bytesToHex(envelope.envelopeId),
    expiresAtMs: computeEnvelopeExpiryMs(envelope),
  };
}

/** Pure builder creating and encoding a new mesh envelope frame. */
export function buildEncodedEnvelopeFrame(params: {
  flags: number;
  sharedSecret: Uint8Array;
  innerBytes: Uint8Array;
  createdAtSec: number;
  difficultyBits: number;
  maxHops?: number;
  ttlSeconds?: number;
}): { envelope: MeshEnvelope; encoded: Uint8Array; envelopeIdHex: string } {
  const envelope = createMeshEnvelope({
    flags: params.flags,
    sharedSecret: params.sharedSecret,
    innerPayload: params.innerBytes,
    maxHops: params.maxHops,
    ttlSeconds: params.ttlSeconds,
    createdAt: params.createdAtSec,
    difficultyBits: params.difficultyBits,
  });
  return {
    envelope,
    encoded: encodeMeshEnvelope(envelope),
    envelopeIdHex: bytesToHex(envelope.envelopeId),
  };
}

/** Pure hop-increment and re-encode step for store-and-forward relaying. */
export function buildRelayedEnvelopeFrame(envelope: MeshEnvelope): {
  relayed: MeshEnvelope;
  relayedBytes: Uint8Array;
  isMedia: boolean;
} {
  const relayed = incrementEnvelopeHop(envelope);
  return {
    relayed,
    relayedBytes: encodeMeshEnvelope(relayed),
    isMedia: isMediaFlag(envelope.flags),
  };
}
