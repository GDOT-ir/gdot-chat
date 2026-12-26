import { signTestBytes } from "@/lib/test/sign-test-helper";
/**
 * Phase 3 round 1b — history-transfer wire format and crypto: the QR, the transcript, the proof
 * that the sender scanned the QR, DSK signatures, the root / segment keys and the chunk AEAD.
 * Fresh ids, keys and secrets per test.
 */
import { randomUUID } from "node:crypto";

import { describe, expect, it } from "vitest";

import { DSK_ALIAS, HardwareKeys } from "@/lib/identity/hardware-keys";
import { MemorySecretStorage, SoftwareKeyBackend } from "@/lib/identity/software-keys";
import { verifyP256 } from "@/lib/identity/signatures";
import {
  createHistoryQr,
  doneMessage,
  encodeHistoryQr,
  HIST_ACK_TYPE,
  HIST_KEY_TYPE,
  HIST_SEGMENT_TYPE,
  HistoryTransferError,
  historyTranscript,
  openChunk,
  parseHistMsg,
  parseHistoryQr,
  sealChunk,
  segmentDigest,
  segmentKey,
  sigMessage,
  sourceKeyAgreement,
  targetKeyAgreement,
  bytesToBase64,
} from "@/lib/history/history-protocol";

const fresh = () => {
  const target = randomUUID();
  const source = randomUUID();
  const { qr, text, ephPriv } = createHistoryQr(target);
  return { target, source, qr, text, ephPriv };
};

describe("history transfer QR", () => {
  it("round-trips and carries a fresh transfer id, key and 32-byte secret each time", () => {
    const a = fresh();
    const b = fresh();
    const parsed = parseHistoryQr(a.text);
    expect(parsed.transferId).toBe(a.qr.transferId);
    expect(parsed.deviceId).toBe(a.target);
    expect(parsed.secret).toEqual(a.qr.secret);
    expect(parsed.ephPub).toEqual(a.qr.ephPub);
    expect(a.text.startsWith("gdot-hist:v1:")).toBe(true);
    expect(a.qr.transferId).not.toBe(b.qr.transferId);
    expect(a.qr.secret).not.toEqual(b.qr.secret);
    expect(encodeHistoryQr(parsed)).toBe(a.text);
  });

  it("refuses link QRs, damaged and truncated codes", () => {
    const a = fresh();
    for (const bad of ["", "gdot-link:v1:abc", a.text.slice(0, -5), a.text + ":x", a.text.replace(a.target, "not-a-uuid")]) {
      expect(() => parseHistoryQr(bad)).toThrow(HistoryTransferError);
    }
  });
});

describe("history transfer key agreement", () => {
  it("both phones derive the same root; the proof binds the QR secret; segment keys differ", () => {
    const a = fresh();
    const ag = sourceKeyAgreement(a.qr, { sourceDeviceId: a.source, listVersion: 3, mediaMode: "all" });
    const root = targetKeyAgreement(a.ephPriv, a.qr.secret, ag.transcript, ag.sourceEphPub, ag.salt, ag.proof);
    expect(root).toEqual(ag.root);
    expect(segmentKey(root, 0)).not.toEqual(segmentKey(root, 1));
    expect(segmentKey(root, 7)).toEqual(segmentKey(ag.root, 7));
  });

  it("someone without the QR secret cannot produce a valid proof", () => {
    const a = fresh();
    const stolen = { ...a.qr, secret: new Uint8Array(32).fill(9) };
    const ag = sourceKeyAgreement(stolen, { sourceDeviceId: a.source, listVersion: 1, mediaMode: "all" });
    expect(() => targetKeyAgreement(a.ephPriv, a.qr.secret, ag.transcript, ag.sourceEphPub, ag.salt, ag.proof)).toThrow(/did not scan/);
  });

  it("changing any transcript field (media mode, list version, ids) breaks the proof", () => {
    const a = fresh();
    const ag = sourceKeyAgreement(a.qr, { sourceDeviceId: a.source, listVersion: 2, mediaMode: "previews" });
    const base = { transferId: a.qr.transferId, sourceDeviceId: a.source, targetDeviceId: a.target, sourceEphPub: ag.sourceEphPub, targetEphPub: a.qr.ephPub, salt: ag.salt };
    const variants = [
      historyTranscript({ ...base, listVersion: 2, mediaMode: "all" }),
      historyTranscript({ ...base, listVersion: 3, mediaMode: "previews" }),
      historyTranscript({ ...base, sourceDeviceId: randomUUID(), listVersion: 2, mediaMode: "previews" }),
    ];
    expect(historyTranscript({ ...base, listVersion: 2, mediaMode: "previews" })).toEqual(ag.transcript);
    for (const t of variants) {
      expect(() => targetKeyAgreement(a.ephPriv, a.qr.secret, t, ag.sourceEphPub, ag.salt, ag.proof)).toThrow(HistoryTransferError);
    }
  });

  it("DSK signatures are role-separated: a source signature does not verify as a target one", async () => {
    const hw = new HardwareKeys({ native: null, software: new SoftwareKeyBackend(new MemorySecretStorage()) });
    const { publicKey } = await hw.createSigningKey(DSK_ALIAS);
    const a = fresh();
    const ag = sourceKeyAgreement(a.qr, { sourceDeviceId: a.source, listVersion: 1, mediaMode: "recent" });
    const sig = await hw.sign(DSK_ALIAS, sigMessage("source", ag.transcript));
    expect(verifyP256(publicKey, sigMessage("source", ag.transcript), sig)).toBe(true);
    expect(verifyP256(publicKey, sigMessage("target", ag.transcript), sig)).toBe(false);
  });
});

describe("history chunk AEAD", () => {
  it("opens only at the same transfer, segment, index and count, and detects tampering", () => {
    const key = segmentKey(new Uint8Array(32).fill(1), 4);
    const tid = randomUUID();
    const plain = new Uint8Array(100).map((_, i) => i);
    const ct = sealChunk(key, tid, 4, 2, 5, plain);
    expect(openChunk(key, tid, 4, 2, 5, ct)).toEqual(plain);
    expect(() => openChunk(key, tid, 4, 3, 5, ct)).toThrow(/integrity/);
    expect(() => openChunk(key, tid, 5, 2, 5, ct)).toThrow(/integrity/);
    expect(() => openChunk(key, tid, 4, 2, 6, ct)).toThrow(/integrity/);
    expect(() => openChunk(key, randomUUID(), 4, 2, 5, ct)).toThrow(/integrity/);
    const flipped = ct.slice();
    flipped[3] ^= 1;
    expect(() => openChunk(key, tid, 4, 2, 5, flipped)).toThrow(/integrity/);
  });

  it("segment digests and the signed end message cover order and content", () => {
    const d1 = segmentDigest([new Uint8Array([1, 2]), new Uint8Array([3])]);
    expect(d1).toEqual(segmentDigest([new Uint8Array([1, 2]), new Uint8Array([3])]));
    expect(d1).not.toEqual(segmentDigest([new Uint8Array([3]), new Uint8Array([1, 2])]));
    const tid = randomUUID();
    const a = doneMessage(tid, [{ seg: 0, digest: d1 }, { seg: 1, digest: d1 }]);
    expect(a).not.toEqual(doneMessage(tid, [{ seg: 0, digest: d1 }]));
    expect(a).not.toEqual(doneMessage(tid, [{ seg: 1, digest: d1 }, { seg: 0, digest: d1 }]));
  });
});

describe("history control messages", () => {
  it("accepts well-formed messages and rejects anything else", () => {
    const tid = randomUUID();
    const b32 = bytesToBase64(new Uint8Array(32));
    const key = { t: HIST_KEY_TYPE, tid, dst: randomUUID(), eph: b32, salt: b32, lv: 2, mode: "all", sig: bytesToBase64(signTestBytes("hist-proto-key", new Uint8Array(32))), proof: b32, est: 10 };
    expect(parseHistMsg(JSON.stringify(key))?.t).toBe(HIST_KEY_TYPE);
    expect(parseHistMsg(JSON.stringify({ ...key, mode: "everything" }))).toBeNull();
    expect(parseHistMsg(JSON.stringify({ ...key, eph: bytesToBase64(new Uint8Array(31)) }))).toBeNull();
    expect(parseHistMsg(JSON.stringify({ ...key, tid: "x" }))).toBeNull();
    const seg = { t: HIST_SEGMENT_TYPE, tid, seg: 0, blob: randomUUID(), size: 100, chunks: 2, psz: 4096, digest: b32 };
    expect(parseHistMsg(JSON.stringify(seg))?.t).toBe(HIST_SEGMENT_TYPE);
    expect(parseHistMsg(JSON.stringify({ ...seg, seg: -1 }))).toBeNull();
    expect(parseHistMsg(JSON.stringify({ ...seg, chunks: 1.5 }))).toBeNull();
    expect(parseHistMsg(JSON.stringify({ t: HIST_ACK_TYPE, tid, seg: -1, resume: true }))?.t).toBe(HIST_ACK_TYPE);
    expect(parseHistMsg("hello")).toBeNull();
    expect(parseHistMsg('{"t":"gdot.own.usk_request.v1"}')).toBeNull();
    expect(parseHistMsg('{"t":"gdot.own.hist_unknown.v1","tid":"' + tid + '"}')).toBeNull();
  });
});
