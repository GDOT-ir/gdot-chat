import { describe, expect, it } from "vitest";
import { MeshEnvelopeFlags } from "../mesh-types";
import {
  buildEncodedEnvelopeFrame,
  buildIncomingMediaDestUri,
  buildLocalMeshMessage,
  buildRelayedEnvelopeFrame,
  bytesToHex,
  decodeAndValidateIncomingFrame,
  decodeInnerBodyBytes,
  decodeReceiptInnerPayload,
  decodeTextInnerPayload,
  decodeUtf8Bytes,
  encodeReceiptInnerPayload,
  encodeTextInnerPayload,
  isMediaFlag,
  mergeAckIntoBitmap,
} from "./frame-codec";

const SECRET = new TextEncoder().encode("test-secret-frame-codec-32bytes!");

describe("mesh frame codec", () => {
  it("converts bytes to lowercase hex and classifies media flags", () => {
    expect(bytesToHex(new Uint8Array([0, 15, 16, 255]))).toBe("000f10ff");
    expect(isMediaFlag(MeshEnvelopeFlags.MEDIA_MANIFEST)).toBe(true);
    expect(isMediaFlag(MeshEnvelopeFlags.MEDIA_CHUNK)).toBe(true);
    expect(isMediaFlag(MeshEnvelopeFlags.MEDIA_ACK)).toBe(true);
    expect(isMediaFlag(MeshEnvelopeFlags.DIRECT_TEXT)).toBe(false);
  });

  it("round-trips text and receipt inner payloads and builds LocalMessage", () => {
    const encoded = encodeTextInnerPayload({
      kind: "direct_text",
      conversationId: "conv-1",
      clientMessageId: "cm-1",
      senderUserId: "u-1",
      senderDeviceId: "d-1",
      payloadBytes: new TextEncoder().encode("secret-body"),
      createdAt: 12345,
    });
    const decoded = decodeTextInnerPayload(encoded);
    expect(decoded).not.toBeNull();
    expect(decodeUtf8Bytes(decodeInnerBodyBytes(decoded!.bodyBase64))).toBe("secret-body");
    const msg = buildLocalMeshMessage(decoded!, "plaintext");
    expect(msg.id).toBe("mesh-cm-1");
    expect(msg.deliveryTransport).toBe("mesh");
    expect(decodeTextInnerPayload(new TextEncoder().encode("{}"))).toBeNull();

    const receiptBytes = encodeReceiptInnerPayload({
      conversationId: "conv-1",
      clientMessageId: "cm-1",
      deliveredAt: 22222,
    });
    expect(decodeReceiptInnerPayload(receiptBytes)).toEqual({
      kind: "delivery_receipt",
      conversationId: "conv-1",
      clientMessageId: "cm-1",
      deliveredAt: 22222,
    });
  });

  it("builds media dest URIs and merges ACK bitmaps", () => {
    expect(buildIncomingMediaDestUri("mesh-in", "t1", "photo.jpg")).toBe("mesh-in/t1-photo.jpg");
    expect(mergeAckIntoBitmap("0,1", { highestContiguousIndex: 2, receivedIndices: [5] })).toBe("0-2,5");
  });

  it("validates incoming frames (decode error, expired, invalid PoW, valid) and increments hops on relay", () => {
    expect(decodeAndValidateIncomingFrame(new Uint8Array([1, 2, 3]), 1000, 1)).toEqual({
      ok: false,
      reason: "decode_error",
    });

    const frame = buildEncodedEnvelopeFrame({
      flags: MeshEnvelopeFlags.DIRECT_TEXT,
      sharedSecret: SECRET,
      innerBytes: new TextEncoder().encode("payload"),
      createdAtSec: 1000,
      ttlSeconds: 60,
      maxHops: 4,
      difficultyBits: 2,
    });
    const ok = decodeAndValidateIncomingFrame(frame.encoded, 1010, 2);
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      expect(ok.envelopeIdHex).toBe(frame.envelopeIdHex);
      expect(ok.expiresAtMs).toBe(1060_000);
      const relayed = buildRelayedEnvelopeFrame(ok.envelope);
      expect(relayed.relayed.hopCount).toBe(1);
      expect(relayed.isMedia).toBe(false);
    }

    expect(decodeAndValidateIncomingFrame(frame.encoded, 2000, 2)).toEqual({
      ok: false,
      reason: "expired",
    });
    expect(decodeAndValidateIncomingFrame(frame.encoded, 1010, 24)).toEqual({
      ok: false,
      reason: "invalid_pow",
    });
  });
});
