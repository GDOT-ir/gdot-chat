import { base64ToBytes } from "@/lib/crypto/encoding";
import {
  advanceChainKey,
  bytesEqual,
  DEFAULT_MAX_SKIP,
  MAX_HARD_SKIP,
  parseDistributionMessage,
  stateFromDistribution,
  type SenderKeyDistribution,
} from "@/lib/crypto/sender-keys";
import type { StoredSenderKey } from "@/lib/db/sender-key-store";
import { zeroize } from "@/lib/identity/bytes";
import { parseSenderKeyRequest } from "@/lib/session/group-control-payload";
import { parseGroupDeliveryKey, parseGroupMetadata, parseMemberProfile, parsePeerDeliveryKey } from "@/lib/session/group-state-payload";
import { handleIncomingGroupDeliveryKey } from "./delivery-key-rotation";
import { mayShareWith, shareOwnKeyWithDevice } from "./sharing";
import { handleIncomingGroupMetadata, handleIncomingMemberProfile, handleIncomingPeerDeliveryKey } from "./state-sync";
import {
  MAX_DISTRIBUTION_CHAIN_GAP,
  MEMBERSHIP_REFRESH_MIN_INTERVAL_MS,
  parseLibSignalDistributionV3,
  SK_REQUEST_REPLY_MIN_INTERVAL_MS,
  stableKeyIdFromUuid,
  type ControlIngestOutcome,
  type ControlPlaintextContext,
  type GroupSenderKeyHost,
  type LibSignalDistributionWireV3,
  type SenderKeyRejectReason,
} from "./types";

/**
 * Handle a decrypted control plaintext (SKD or SK request).
 * Returns true if consumed — consumed messages are never shown as chat text,
 * even when rejected.
 */
export async function ingestControlPlaintext(
  host: GroupSenderKeyHost,
  plaintext: string,
  ctx?: ControlPlaintextContext,
): Promise<boolean> {
  return (await ingestControlPlaintextDetailed(host, plaintext, ctx)).consumed;
}

export async function ingestControlPlaintextDetailed(
  host: GroupSenderKeyHost,
  plaintext: string,
  ctx?: ControlPlaintextContext,
): Promise<ControlIngestOutcome> {
  const v3Dist = parseLibSignalDistributionV3(plaintext);
  if (v3Dist) {
    const outcome = await ingestLibSignalDistributionV3(host, v3Dist, ctx);
    if (!outcome.accepted) {
      host.getDeps().logSecurityEvent?.({
        kind: "sender_key_distribution",
        groupId: v3Dist.groupId,
        reason: outcome.reason ?? "rejected",
      });
    }
    return { consumed: true, kind: "distribution", ...outcome };
  }
  const parsedDist = parseDistributionMessage(plaintext);
  if (parsedDist) {
    const outcome = await ingestDistributionParsed(host, parsedDist, ctx);
    if (!outcome.accepted) {
      host.getDeps().logSecurityEvent?.({
        kind: "sender_key_distribution",
        groupId:
          parsedDist.kind === "v2" ? parsedDist.distribution.groupId : undefined,
        reason: outcome.reason ?? "rejected",
      });
    }
    return { consumed: true, kind: "distribution", ...outcome };
  }
  const memberProfile = parseMemberProfile(plaintext);
  if (memberProfile) {
    const outcome = await handleIncomingMemberProfile(host, memberProfile, ctx);
    if (!outcome.accepted && outcome.reason) {
      host.getDeps().logSecurityEvent?.({
        kind: "member_profile",
        groupId: memberProfile.groupId,
        reason: outcome.reason,
      });
    }
    return { consumed: true, kind: "member_profile", ...outcome };
  }
  const groupMeta = parseGroupMetadata(plaintext);
  if (groupMeta) {
    const outcome = await handleIncomingGroupMetadata(host, groupMeta, ctx);
    if (!outcome.accepted && outcome.reason) {
      host.getDeps().logSecurityEvent?.({
        kind: "group_metadata",
        groupId: groupMeta.groupId,
        reason: outcome.reason,
      });
    }
    return { consumed: true, kind: "group_metadata", ...outcome };
  }
  const deliveryKey = parseGroupDeliveryKey(plaintext);
  if (deliveryKey) {
    const outcome = await handleIncomingGroupDeliveryKey(host, deliveryKey, ctx);
    if (!outcome.accepted && outcome.reason) {
      host.getDeps().logSecurityEvent?.({
        kind: "group_delivery_key",
        groupId: deliveryKey.groupId,
        reason: outcome.reason,
      });
    }
    return { consumed: true, kind: "group_delivery_key", ...outcome };
  }
  const peerDeliveryKey = parsePeerDeliveryKey(plaintext);
  if (peerDeliveryKey) {
    const outcome = await handleIncomingPeerDeliveryKey(host, peerDeliveryKey, ctx);
    if (!outcome.accepted && outcome.reason) {
      host.getDeps().logSecurityEvent?.({
        kind: "peer_delivery_key",
        groupId: peerDeliveryKey.groupId,
        reason: outcome.reason,
      });
    }
    return { consumed: true, kind: "peer_delivery_key", ...outcome };
  }
  const req = parseSenderKeyRequest(plaintext);
  if (!req) return { consumed: false };
  const outcome = await handleSenderKeyRequest(host, req, ctx);
  if (!outcome.replied && outcome.reason) {
    host.getDeps().logSecurityEvent?.({
      kind: "sender_key_request",
      groupId: req.groupId,
      reason: outcome.reason,
    });
  }
  return { consumed: true, kind: "request", ...outcome };
}

/**
 * SEC-06: reply only to the authenticated 1:1 sender, only if it is the
 * requester named in the payload, and only if it is an active member.
 */
async function handleSenderKeyRequest(
  host: GroupSenderKeyHost,
  req: { groupId: string; requesterUserId: string; requesterDeviceId: string },
  ctx?: ControlPlaintextContext,
): Promise<{ replied: boolean; reason?: SenderKeyRejectReason }> {
  const deps = host.getDeps();
  if (!ctx) return { replied: false, reason: "no_context" };
  if (ctx.channel !== "direct") return { replied: false, reason: "wrong_channel" };
  if (
    req.requesterUserId !== ctx.senderUserId ||
    req.requesterDeviceId !== ctx.senderDeviceId
  ) {
    return { replied: false, reason: "sender_mismatch" };
  }
  if (
    req.requesterUserId === deps.localUserId &&
    req.requesterDeviceId === deps.localDeviceId
  ) {
    return { replied: false, reason: "own_key" };
  }
  if (!(await isActiveMember(host, req.groupId, deps.localUserId, true))) {
    return { replied: false, reason: "self_not_member" };
  }
  if (!(await isActiveMember(host, req.groupId, req.requesterUserId, true))) {
    return { replied: false, reason: "sender_not_member" };
  }
  if (!(await mayShareWith(host, req.groupId, req.requesterUserId))) {
    return { replied: false, reason: "not_reviewed" };
  }
  const rlKey = `${req.groupId}|${req.requesterUserId}|${req.requesterDeviceId}`;
  const now = host.clock();
  const last = host.lastReplyAt.get(rlKey);
  if (last !== undefined && now - last < SK_REQUEST_REPLY_MIN_INTERVAL_MS) {
    return { replied: false, reason: "rate_limited" };
  }
  host.lastReplyAt.set(rlKey, now);
  await shareOwnKeyWithDevice(
    host,
    req.groupId,
    req.requesterUserId,
    req.requesterDeviceId,
  );
  return { replied: true };
}

/** @deprecated use ingestControlPlaintext with an authenticated context. */
export async function ingestDistribution(
  host: GroupSenderKeyHost,
  plaintext: string,
  ctx?: ControlPlaintextContext,
): Promise<boolean> {
  const parsed = parseDistributionMessage(plaintext);
  if (!parsed) return false;
  await ingestDistributionParsed(host, parsed, ctx);
  return true;
}

/**
 * SEC-01: accept an SKD only over a 1:1 Signal session, only from the device
 * that owns the key, only from an active member, and never let it replace
 * different key material already stored for (sender, keyId).
 */
async function ingestLibSignalDistributionV3(
  host: GroupSenderKeyHost,
  d: LibSignalDistributionWireV3,
  ctx?: ControlPlaintextContext,
): Promise<{ accepted: boolean; reason?: SenderKeyRejectReason }> {
  const deps = host.getDeps();
  if (!deps.libSignal) return { accepted: false, reason: "unsupported_version" };
  if (!ctx) return { accepted: false, reason: "no_context" };
  if (ctx.channel !== "direct") return { accepted: false, reason: "wrong_channel" };
  if (d.senderUserId !== ctx.senderUserId || d.senderDeviceId !== ctx.senderDeviceId) {
    return { accepted: false, reason: "sender_mismatch" };
  }
  if (d.senderUserId === deps.localUserId && d.senderDeviceId === deps.localDeviceId) {
    return { accepted: false, reason: "own_key" };
  }
  if (!(await isActiveMember(host, d.groupId, d.senderUserId, true))) {
    return { accepted: false, reason: "sender_not_member" };
  }
  if (!(await isActiveMember(host, d.groupId, deps.localUserId, false))) {
    return { accepted: false, reason: "self_not_member" };
  }
  const distBytes = base64ToBytes(d.distributionMessageBase64);
  const currentDeps = host.getDeps();
  await currentDeps.libSignal!.provider.processSenderKeyDistributionMessage(
    currentDeps.libSignal!.stores,
    { name: d.senderDeviceId, deviceId: 1 },
    distBytes,
  );
  await currentDeps.store.upsert({
    groupId: d.groupId,
    senderUserId: d.senderUserId,
    senderDeviceId: d.senderDeviceId,
    keyId: stableKeyIdFromUuid(d.distributionId),
    iteration: 0,
    chainKey: new Uint8Array(32),
    signingPublicKey: new Uint8Array(32),
    signingPrivateKey: null,
    isOwn: false,
    updatedAt: host.clock(),
  });
  return { accepted: true };
}

async function ingestDistributionParsed(
  host: GroupSenderKeyHost,
  parsed: NonNullable<ReturnType<typeof parseDistributionMessage>>,
  ctx?: ControlPlaintextContext,
): Promise<{ accepted: boolean; reason?: SenderKeyRejectReason }> {
  const deps = host.getDeps();
  if (parsed.kind !== "v2") return { accepted: false, reason: "unsupported_version" };
  const d = parsed.distribution;
  if (!ctx) return { accepted: false, reason: "no_context" };
  if (ctx.channel !== "direct") return { accepted: false, reason: "wrong_channel" };
  if (
    d.senderUserId !== ctx.senderUserId ||
    d.senderDeviceId !== ctx.senderDeviceId
  ) {
    return { accepted: false, reason: "sender_mismatch" };
  }
  if (
    d.senderUserId === deps.localUserId &&
    d.senderDeviceId === deps.localDeviceId
  ) {
    return { accepted: false, reason: "own_key" };
  }
  if (!(await isActiveMember(host, d.groupId, d.senderUserId, true))) {
    return { accepted: false, reason: "sender_not_member" };
  }
  if (!(await isActiveMember(host, d.groupId, deps.localUserId, false))) {
    return { accepted: false, reason: "self_not_member" };
  }

  const existing = await deps.store.get(
    d.groupId,
    d.senderUserId,
    d.senderDeviceId,
    d.keyId,
  );
  if (existing) {
    if (isSameKey(existing, d)) {
      // Re-share of a key we already hold: keep ours (never rewind) — unless we
      // fell more than DEFAULT_MAX_SKIP behind it (SEC-19), see below.
      await adoptForwardDistributionIfTooFarBehind(host, existing, d);
      return { accepted: true };
    }
    // SEC-19: same signing key and the distribution is more than
    // MAX_DISTRIBUTION_CHAIN_GAP ahead, so the chain walk cannot prove it, but
    // the sender has moved far past us. Treat like the verified case below.
    if (
      !existing.isOwn &&
      bytesEqual(existing.signingPublicKey, d.signingPublicKey) &&
      d.iteration - existing.iteration > MAX_DISTRIBUTION_CHAIN_GAP &&
      (await adoptForwardDistributionIfTooFarBehind(host, existing, d))
    ) {
      return { accepted: true };
    }
    return { accepted: false, reason: "conflicting_key" };
  }

  const state = stateFromDistribution(d);
  await deps.store.upsert({
    groupId: d.groupId,
    senderUserId: d.senderUserId,
    senderDeviceId: d.senderDeviceId,
    keyId: state.keyId,
    iteration: state.iteration,
    chainKey: state.chainKey,
    signingPublicKey: state.signingPublicKey,
    signingPrivateKey: null,
    isOwn: false,
    updatedAt: host.clock(),
  });
  return { accepted: true };
}

/** Same signing key and the chains are the same ratchet at different points. */
function isSameKey(existing: StoredSenderKey, d: SenderKeyDistribution): boolean {
  if (!bytesEqual(existing.signingPublicKey, d.signingPublicKey)) return false;
  const gap = d.iteration - existing.iteration;
  if (Math.abs(gap) > MAX_DISTRIBUTION_CHAIN_GAP) return false;
  // Distribution consistency may legitimately walk up to
  // MAX_DISTRIBUTION_CHAIN_GAP (2000) steps, above the 500 default (SEC-19).
  let advanced: Uint8Array | null = null;
  try {
    if (gap >= 0) {
      advanced = advanceChainKey(existing.chainKey, gap, MAX_HARD_SKIP);
      return bytesEqual(advanced, d.chainKey);
    }
    advanced = advanceChainKey(d.chainKey, -gap, MAX_HARD_SKIP);
    return bytesEqual(advanced, existing.chainKey);
  } catch {
    return false;
  } finally {
    zeroize(advanced);
  }
}

/**
 * SEC-19: Sender Keys ratchet forward only, so a sender's fresh distribution
 * carries its CURRENT chain position. If we are more than DEFAULT_MAX_SKIP
 * messages behind that position, every new message from this sender fails with
 * TOO_OLD. The distribution arrived over the sender's authenticated 1:1 Signal
 * session and was proven (or, beyond the walk bound, matched by signing key +
 * keyId and strictly newer) to be the same sender key, so move our stored
 * receiving state forward to it. Never rewinds; never touches our own keys.
 * Messages between our old position and the new one can no longer be opened
 * (they were already beyond the skip bound).
 */
async function adoptForwardDistributionIfTooFarBehind(
  host: GroupSenderKeyHost,
  existing: StoredSenderKey,
  d: SenderKeyDistribution,
): Promise<boolean> {
  if (existing.isOwn) return false;
  if (d.iteration - existing.iteration <= DEFAULT_MAX_SKIP) return false;
  await host.getDeps().store.upsert({
    ...existing,
    iteration: d.iteration,
    chainKey: new Uint8Array(d.chainKey),
    signingPrivateKey: null,
    updatedAt: host.clock(),
  });
  return true;
}

async function isActiveMember(
  host: GroupSenderKeyHost,
  groupId: string,
  userId: string,
  allowRefresh: boolean,
): Promise<boolean> {
  const check = async () =>
    (await host.getDeps().groupStore.listMembers(groupId, true)).some(
      (m) => m.userId === userId,
    );
  if (await check()) return true;
  if (!allowRefresh || !host.getDeps().refreshMembership) return false;
  const now = host.clock();
  const last = host.lastRefreshAt.get(groupId);
  if (last !== undefined && now - last < MEMBERSHIP_REFRESH_MIN_INTERVAL_MS) {
    return false;
  }
  host.lastRefreshAt.set(groupId, now);
  try {
    await host.getDeps().refreshMembership!(groupId);
  } catch {
    return false;
  }
  return check();
}
