import { randomBytes } from "@noble/hashes/utils.js";
import { describe, expect, it } from "vitest";

import {
  BLE_FRAME_HEADER_BYTES,
  BleReassembler,
  DEFAULT_MAX_HOPS,
  DEFAULT_TTL_SECONDS,
  MESH_ENVELOPE_HEADER_BYTES,
  MESH_ENVELOPE_VERSION,
  MESH_TAG_EPOCH_SECONDS,
  canRelayMeshEnvelope,
  computeMeshPowNonce,
  computeRoutingTag,
  crc32,
  createMeshEnvelope,
  decodeMeshEnvelope,
  encodeMeshEnvelope,
  fragmentBlePacket,
  incrementEnvelopeHop,
  isMeshEnvelopeExpired,
  matchesRoutingTag,
  openMeshOuterPayload,
  sealMeshOuterPayload,
  verifyMeshPow,
} from "./mesh-envelope";
import { MeshEnvelopeFlags } from "./mesh-types";

describe("MeshEnvelope binary codec, rotating tags, outer AEAD, PoW & BLE framing", () => {
  it("round-trips a binary MeshEnvelope and rejects malformed inputs", () => {
    const secret = randomBytes(32);
    const plaintext = new TextEncoder().encode("offline libsignal ciphertext bytes");
    const env = createMeshEnvelope({
      flags: MeshEnvelopeFlags.DIRECT_TEXT,
      sharedSecret: secret,
      innerPayload: plaintext,
      createdAt: 1_765_000_000,
      difficultyBits: 8,
    });

    const wire = encodeMeshEnvelope(env);
    expect(wire.length).toBe(MESH_ENVELOPE_HEADER_BYTES + env.payload.length);

    const decoded = decodeMeshEnvelope(wire);
    expect(decoded.version).toBe(MESH_ENVELOPE_VERSION);
    expect(decoded.flags).toBe(MeshEnvelopeFlags.DIRECT_TEXT);
    expect(decoded.hopCount).toBe(0);
    expect(decoded.maxHops).toBe(DEFAULT_MAX_HOPS);
    expect(decoded.ttlSeconds).toBe(DEFAULT_TTL_SECONDS);
    expect(decoded.createdAt).toBe(1_765_000_000);
    expect(decoded.envelopeId).toEqual(env.envelopeId);
    expect(decoded.routingTag).toEqual(env.routingTag);
    expect(decoded.powNonce).toEqual(env.powNonce);
    expect(decoded.payload).toEqual(env.payload);

    // Truncated input rejected
    expect(() => decodeMeshEnvelope(wire.subarray(0, 20))).toThrow(/truncated/i);
    // Payload length mismatch rejected
    expect(() => decodeMeshEnvelope(wire.subarray(0, wire.length - 1))).toThrow(/mismatch/i);
    // Unsupported version rejected
    const badVer = wire.slice();
    badVer[0] = 99;
    expect(() => decodeMeshEnvelope(badVer)).toThrow(/Unsupported MeshEnvelope version/i);
  });

  it("rotates 8-byte routing tags hourly and matches within the 3-hour clock-skew window", () => {
    const secret = randomBytes(32);
    const otherSecret = randomBytes(32);
    const baseTime = 1_765_000_800; // mid-hour

    const tagNow = computeRoutingTag(secret, baseTime);
    const tagPrevHour = computeRoutingTag(secret, baseTime - MESH_TAG_EPOCH_SECONDS);
    const tagNextHour = computeRoutingTag(secret, baseTime + MESH_TAG_EPOCH_SECONDS);
    const tagTwoHoursAgo = computeRoutingTag(secret, baseTime - 2 * MESH_TAG_EPOCH_SECONDS);
    const tagTwoHoursAhead = computeRoutingTag(secret, baseTime + 2 * MESH_TAG_EPOCH_SECONDS);

    expect(tagNow.length).toBe(8);
    expect(tagNow).not.toEqual(tagPrevHour);
    expect(tagNow).not.toEqual(tagNextHour);

    // Default skewHours = 1 -> matches previous, current, and next hour
    expect(matchesRoutingTag(tagNow, secret, baseTime)).toBe(true);
    expect(matchesRoutingTag(tagPrevHour, secret, baseTime)).toBe(true);
    expect(matchesRoutingTag(tagNextHour, secret, baseTime)).toBe(true);

    // Outside 3-hour window rejected
    expect(matchesRoutingTag(tagTwoHoursAgo, secret, baseTime)).toBe(false);
    expect(matchesRoutingTag(tagTwoHoursAhead, secret, baseTime)).toBe(false);

    // Wrong secret rejected
    expect(matchesRoutingTag(tagNow, otherSecret, baseTime)).toBe(false);
  });

  it("seals and opens outer AES-256-GCM payload and detects tampering", () => {
    const secret = randomBytes(32);
    const envId = randomBytes(16);
    const tag = computeRoutingTag(secret, 1_765_000_000);
    const inner = new TextEncoder().encode("secret-inner-payload");

    const sealed = sealMeshOuterPayload(
      secret,
      envId,
      tag,
      MeshEnvelopeFlags.GROUP_TEXT,
      inner,
    );
    const opened = openMeshOuterPayload(
      secret,
      envId,
      tag,
      MeshEnvelopeFlags.GROUP_TEXT,
      sealed,
    );
    expect(opened).toEqual(inner);

    // Tampered ciphertext rejected
    const tampered = sealed.slice();
    tampered[tampered.length - 1] = tampered[tampered.length - 1]! ^ 0xff;
    expect(() =>
      openMeshOuterPayload(secret, envId, tag, MeshEnvelopeFlags.GROUP_TEXT, tampered),
    ).toThrow();

    // Tampered AAD (flags) rejected
    expect(() =>
      openMeshOuterPayload(secret, envId, tag, MeshEnvelopeFlags.DIRECT_TEXT, sealed),
    ).toThrow();

    // Wrong secret rejected
    expect(() =>
      openMeshOuterPayload(randomBytes(32), envId, tag, MeshEnvelopeFlags.GROUP_TEXT, sealed),
    ).toThrow();
  });

  it("computes and verifies hashcash PoW and rejects spam or tampered payloads", () => {
    const env = createMeshEnvelope({
      flags: MeshEnvelopeFlags.DIRECT_TEXT,
      sharedSecret: randomBytes(32),
      innerPayload: new TextEncoder().encode("legit message"),
      difficultyBits: 10,
    });

    expect(verifyMeshPow(env, 10)).toBe(true);

    // Tampering with payload invalidates PoW
    const tamperedPayload = env.payload.slice();
    tamperedPayload[0] = tamperedPayload[0]! ^ 0x01;
    expect(verifyMeshPow({ ...env, payload: tamperedPayload }, 10)).toBe(false);

    // Forged spam nonce fails high difficulty check reliably
    const spamNonce = new Uint8Array(8);
    expect(verifyMeshPow({ ...env, powNonce: spamNonce }, 24)).toBe(false);

    // Explicit computeMeshPowNonce check
    const recomputed = computeMeshPowNonce(env, 10);
    expect(verifyMeshPow({ ...env, powNonce: recomputed }, 10)).toBe(true);
  });

  it("enforces hop limits (maxHops = 4) and 24-hour TTL expiry", () => {
    const createdAt = 1_765_000_000;
    let env = createMeshEnvelope({
      flags: MeshEnvelopeFlags.DIRECT_TEXT,
      sharedSecret: randomBytes(32),
      innerPayload: new Uint8Array([1, 2, 3]),
      createdAt,
      maxHops: 4,
      ttlSeconds: 86_400,
      difficultyBits: 6,
    });

    expect(isMeshEnvelopeExpired(env, createdAt + 86_400)).toBe(false);
    expect(isMeshEnvelopeExpired(env, createdAt + 86_401)).toBe(true);
    expect(canRelayMeshEnvelope(env, createdAt + 86_401)).toBe(false);

    for (let hop = 0; hop < 4; hop++) {
      expect(canRelayMeshEnvelope(env, createdAt + 100)).toBe(true);
      env = incrementEnvelopeHop(env);
    }
    expect(env.hopCount).toBe(4);
    expect(canRelayMeshEnvelope(env, createdAt + 100)).toBe(false);
    expect(() => incrementEnvelopeHop(env)).toThrow(/reached maxHops/i);
  });

  it("fragments and reassembles BLE frames across MTUs and rejects CRC-32 corruption", () => {
    const packet = randomBytes(2_500);
    const frames = fragmentBlePacket(packet, 185);
    expect(frames.length).toBeGreaterThan(10);

    // Verify out-of-order reassembly
    const reassembler = new BleReassembler();
    let assembled: Uint8Array | null = null;
    for (const frame of [...frames].reverse()) {
      assembled = reassembler.pushFrame(frame);
    }
    expect(assembled).toEqual(packet);
    expect(reassembler.pendingCount).toBe(0);

    // Verify larger MTU (512)
    const frames512 = fragmentBlePacket(packet, 512);
    expect(frames512.length).toBeLessThan(frames.length);
    let assembled512: Uint8Array | null = null;
    for (const frame of frames512) {
      assembled512 = reassembler.pushFrame(frame);
    }
    expect(assembled512).toEqual(packet);

    // Verify CRC-32 corruption rejection
    const corrupted = frames[0]!.slice();
    corrupted[BLE_FRAME_HEADER_BYTES] = corrupted[BLE_FRAME_HEADER_BYTES]! ^ 0xff;
    expect(() => reassembler.pushFrame(corrupted)).toThrow(/CRC-32 mismatch/i);

    // Standard IEEE CRC-32 test vector: "123456789" -> 0xCBF43926
    expect(crc32(new TextEncoder().encode("123456789"))).toBe(0xcbf43926);
  });
});
