import { describe, expect, it } from "vitest";
import { createMeshEnvelope } from "../mesh-envelope";
import { MeshEnvelopeFlags } from "../mesh-types";
import {
  computeEnvelopeExpiryMs,
  evaluateRelayEligibility,
  hasRemainingHops,
  isEnvelopeExpiredAt,
  resolveEnvelopeTiming,
  shouldRelayAfterLocalDelivery,
} from "./ttl-and-hops";

const SECRET = new TextEncoder().encode("test-secret-ttl-hops-32bytes!!!!");

describe("mesh TTL and hop helpers", () => {
  it("resolves defaults and overrides for envelope timing", () => {
    const t = resolveEnvelopeTiming(10_500, { ttlSeconds: 60, maxHops: 4 });
    expect(t).toEqual({
      nowSec: 10,
      ttlSeconds: 60,
      maxHops: 4,
      expiresAtMs: 70_000,
    });
    expect(computeEnvelopeExpiryMs({ createdAt: 10, ttlSeconds: 60 })).toBe(70_000);
  });

  it("checks expiry, remaining hops, and group fan-out rule", () => {
    const env = createMeshEnvelope({
      flags: MeshEnvelopeFlags.GROUP_TEXT,
      sharedSecret: SECRET,
      innerPayload: new TextEncoder().encode("hi"),
      createdAt: 1000,
      ttlSeconds: 100,
      maxHops: 3,
      difficultyBits: 1,
    });
    expect(isEnvelopeExpiredAt(env, 1050)).toBe(false);
    expect(isEnvelopeExpiredAt(env, 1101)).toBe(true);
    expect(hasRemainingHops({ hopCount: 2, maxHops: 3 })).toBe(true);
    expect(hasRemainingHops({ hopCount: 3, maxHops: 3 })).toBe(false);
    expect(shouldRelayAfterLocalDelivery(MeshEnvelopeFlags.GROUP_TEXT)).toBe(true);
    expect(shouldRelayAfterLocalDelivery(MeshEnvelopeFlags.DIRECT_TEXT)).toBe(false);
    expect(shouldRelayAfterLocalDelivery(MeshEnvelopeFlags.DELIVERY_RECEIPT)).toBe(false);
  });

  it("evaluates relay eligibility reasons accurately", () => {
    const env = createMeshEnvelope({
      flags: MeshEnvelopeFlags.DIRECT_TEXT,
      sharedSecret: SECRET,
      innerPayload: new TextEncoder().encode("hello"),
      createdAt: 1000,
      ttlSeconds: 60,
      maxHops: 2,
      difficultyBits: 1,
    });
    expect(evaluateRelayEligibility(env, 1010, false)).toEqual({
      eligible: false,
      reason: "relay_disabled",
    });
    expect(evaluateRelayEligibility(env, 2000, true)).toEqual({
      eligible: false,
      reason: "expired",
    });
    expect(evaluateRelayEligibility({ ...env, hopCount: 2 }, 1010, true)).toEqual({
      eligible: false,
      reason: "max_hops",
    });
    expect(evaluateRelayEligibility(env, 1010, true)).toEqual({ eligible: true });
  });
});
