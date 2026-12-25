/**
 * Inbound packet validation, deduplication, route matching, dispatch, and multi-hop relay.
 */
import { openMeshOuterPayload } from "../mesh-envelope";
import type { MeshPacketEvent } from "../mesh-types";
import { dispatchAddressedPayload } from "./addressed-dispatch";
import { buildRelayedEnvelopeFrame, decodeAndValidateIncomingFrame } from "./frame-codec";
import type { MeshRelayHost } from "./host";
import { sendDirectToPeer } from "./peer-transport";
import { buildRelayQueueItem } from "./queue-policy";
import { combineRoutes, findMatchingRoute, selectRelayTargetPeers } from "./routing-and-rate-limit";
import { evaluateRelayEligibility, shouldRelayAfterLocalDelivery } from "./ttl-and-hops";
import type { MeshRouteEntry } from "./types";

async function getAllRoutes(host: MeshRelayHost): Promise<MeshRouteEntry[]> {
  const dynamic = host.resolveRoutesFn ? await host.resolveRoutesFn() : undefined;
  return combineRoutes(host.routes, dynamic);
}

export async function handleIncomingPacket(
  host: MeshRelayHost,
  event: MeshPacketEvent,
): Promise<void> {
  const nowMs = host.nowMs();
  const nowSec = Math.floor(nowMs / 1000);
  if (!host.rateLimiter.allow(event.peerId, nowMs)) return;

  const decoded = decodeAndValidateIncomingFrame(event.data, nowSec, host.powDifficultyBits);
  if (!decoded.ok) return;
  const { envelope, envelopeIdHex, expiresAtMs } = decoded;
  if (await host.store.hasSeen(envelopeIdHex)) return;

  await host.store.markSeen(envelopeIdHex, nowMs, expiresAtMs);
  host.sentToPeer.mark(event.peerId, envelopeIdHex);

  const matchedRoute = findMatchingRoute(envelope.routingTag, await getAllRoutes(host), nowSec, 1);
  if (matchedRoute) {
    let inner: Uint8Array;
    try {
      inner = openMeshOuterPayload(
        matchedRoute.sharedSecret,
        envelope.envelopeId,
        envelope.routingTag,
        envelope.flags,
        envelope.payload,
        envelope.version,
      );
    } catch {
      return;
    }
    await dispatchAddressedPayload(host, envelope, inner, matchedRoute, event.peerId);
    if (!shouldRelayAfterLocalDelivery(envelope.flags)) return;
  }

  const settings = host.getSettings();
  if (!evaluateRelayEligibility(envelope, nowSec, settings.relayEnabled).eligible) return;
  const { relayed, relayedBytes, isMedia } = buildRelayedEnvelopeFrame(envelope);
  const enq = await host.store.enqueue(
    buildRelayQueueItem({
      envelopeId: envelopeIdHex,
      isOwn: false,
      isMedia,
      hopCount: relayed.hopCount,
      maxHops: relayed.maxHops,
      expiresAt: expiresAtMs,
      createdAt: nowMs,
      envelopeBlob: relayedBytes,
    }),
    {
      relayTextMaxBytes: settings.relayTextMaxBytes,
      relayMediaMaxBytes: settings.relayMediaMaxBytes,
    },
  );
  if (!enq.accepted) return;

  for (const peer of selectRelayTargetPeers(host.peers.values(), event.peerId)) {
    try {
      await sendDirectToPeer(host, peer.peerId, relayedBytes);
      host.sentToPeer.mark(peer.peerId, envelopeIdHex);
    } catch {
      // Ignore transient peer send failures; envelope stays queued.
    }
  }
}

