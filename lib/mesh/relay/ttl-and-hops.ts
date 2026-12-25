/**
 * Pure TTL, expiry, and hop-limit decisions for mesh envelopes.
 */
import {
  canRelayMeshEnvelope,
  DEFAULT_MAX_HOPS,
  DEFAULT_TTL_SECONDS,
  isMeshEnvelopeExpired,
} from "../mesh-envelope";
import { MeshEnvelopeFlags, type MeshEnvelope } from "../mesh-types";

export interface EnvelopeTiming {
  nowSec: number;
  ttlSeconds: number;
  maxHops: number;
  expiresAtMs: number;
}

/** Resolve creation timestamp, TTL, hop cap, and expiry in ms for a new envelope. */
export function resolveEnvelopeTiming(
  nowMs: number,
  overrides?: { ttlSeconds?: number; maxHops?: number },
): EnvelopeTiming {
  const nowSec = Math.floor(nowMs / 1000);
  const ttlSeconds = overrides?.ttlSeconds ?? DEFAULT_TTL_SECONDS;
  const maxHops = overrides?.maxHops ?? DEFAULT_MAX_HOPS;
  return {
    nowSec,
    ttlSeconds,
    maxHops,
    expiresAtMs: (nowSec + ttlSeconds) * 1000,
  };
}

/** Compute an existing envelope's expiry timestamp in ms. */
export function computeEnvelopeExpiryMs(envelope: Pick<MeshEnvelope, "createdAt" | "ttlSeconds">): number {
  return (envelope.createdAt + envelope.ttlSeconds) * 1000;
}

/** Check whether an envelope is expired at the given epoch second. */
export function isEnvelopeExpiredAt(
  envelope: MeshEnvelope,
  nowSec: number,
): boolean {
  return isMeshEnvelopeExpired(envelope, nowSec);
}

/** Check whether an envelope has hop budget left to be forwarded. */
export function hasRemainingHops(envelope: Pick<MeshEnvelope, "hopCount" | "maxHops">): boolean {
  return envelope.hopCount < envelope.maxHops;
}

/**
 * Group text messages addressed to us are still relayed onward so other group
 * members can receive them; direct messages, receipts, and media stop here.
 */
export function shouldRelayAfterLocalDelivery(flags: number): boolean {
  return flags === MeshEnvelopeFlags.GROUP_TEXT;
}

/** Pure relay eligibility gate combining relayEnabled setting, expiry, and hop limit. */
export function evaluateRelayEligibility(
  envelope: MeshEnvelope,
  nowSec: number,
  relayEnabled: boolean,
): { eligible: boolean; reason?: "relay_disabled" | "expired" | "max_hops" } {
  if (!relayEnabled) return { eligible: false, reason: "relay_disabled" };
  if (isMeshEnvelopeExpired(envelope, nowSec)) return { eligible: false, reason: "expired" };
  if (!hasRemainingHops(envelope)) return { eligible: false, reason: "max_hops" };
  if (!canRelayMeshEnvelope(envelope, nowSec)) return { eligible: false, reason: "max_hops" };
  return { eligible: true };
}
