/**
 * Pure routing, peer transport selection, BLE speedup announcement rules,
 * radio activation policy, and per-peer sliding-window rate limiting.
 */
import { matchesRoutingTag } from "../mesh-envelope";
import {
  selectFastestTransport,
  settingsToEnabledMap,
  shouldPromptBleSpeedup,
  type MeshCapabilities,
  type MeshPeer,
  type MeshSettings,
  type MeshTransportKind,
} from "../mesh-types";
import type { MeshBleSpeedupCheck, MeshRouteEntry } from "./types";

/** Sliding-window rate limiter keyed by peer ID. */
export class PeerRateLimiter {
  private readonly windows = new Map<string, number[]>();

  constructor(
    private readonly maxPacketsPerWindow: number,
    private readonly windowMs: number,
  ) {}

  allow(peerId: string, nowMs: number): boolean {
    let timestamps = this.windows.get(peerId);
    if (!timestamps) {
      timestamps = [];
      this.windows.set(peerId, timestamps);
    }
    const cutoff = nowMs - this.windowMs;
    while (timestamps.length > 0 && timestamps[0]! < cutoff) {
      timestamps.shift();
    }
    if (timestamps.length >= this.maxPacketsPerWindow) {
      return false;
    }
    timestamps.push(nowMs);
    return true;
  }

  clearPeer(peerId: string): void {
    this.windows.delete(peerId);
  }

  clearAll(): void {
    this.windows.clear();
  }
}

/** Merge static and dynamic route maps; dynamic entries override static ones by conversationId. */
export function combineRoutes(
  staticRoutes: ReadonlyMap<string, MeshRouteEntry>,
  dynamicRoutes?: readonly MeshRouteEntry[],
): MeshRouteEntry[] {
  const combined = new Map<string, MeshRouteEntry>(staticRoutes);
  if (dynamicRoutes) {
    for (const r of dynamicRoutes) combined.set(r.conversationId, r);
  }
  return Array.from(combined.values());
}

/** Find the first route whose shared secret matches the envelope's rotating routing tag. */
export function findMatchingRoute(
  routingTag: Uint8Array,
  routes: readonly MeshRouteEntry[],
  nowSec: number,
  windowHours = 1,
): MeshRouteEntry | null {
  for (const route of routes) {
    if (matchesRoutingTag(routingTag, route.sharedSecret, nowSec, windowHours)) {
      return route;
    }
  }
  return null;
}

/** Determine whether mesh radios should run given settings, reachability, and manual override. */
export function shouldRadiosBeRunning(params: {
  settings: Pick<MeshSettings, "enabled" | "mode">;
  serverReachable: boolean;
  manualOverrideActive: boolean;
}): boolean {
  if (!params.settings.enabled) return false;
  if (params.settings.mode === "always_on") return true;
  // auto_fallback: off while server is reachable unless manually overridden
  return !params.serverReachable || params.manualOverrideActive;
}

/** Decide whether to prompt the user to pair Classic BT for faster BLE media transfer. */
export function evaluateBleMediaSpeedup(params: {
  active: boolean;
  settings: MeshSettings;
  capabilities: MeshCapabilities | null;
  peers: ReadonlyMap<string, MeshPeer>;
  peerId?: string;
}): MeshBleSpeedupCheck {
  if (!params.active || !params.settings.enabled) {
    return { shouldPrompt: false };
  }
  const cap = params.capabilities;
  if (
    cap &&
    (!cap.supportsClassicPairing ||
      cap.classicBt === false ||
      !cap.supportedTransports.includes("classic_bt"))
  ) {
    return { shouldPrompt: false };
  }
  const enabledMap = settingsToEnabledMap(params.settings);
  if (params.peerId) {
    const peer = params.peers.get(params.peerId);
    if (!peer) return { shouldPrompt: false };
    if (shouldPromptBleSpeedup(peer, true, enabledMap)) {
      return { shouldPrompt: true, peerId: peer.peerId, peer };
    }
    return { shouldPrompt: false };
  }
  for (const peer of params.peers.values()) {
    if (shouldPromptBleSpeedup(peer, true, enabledMap)) {
      return { shouldPrompt: true, peerId: peer.peerId, peer };
    }
  }
  return { shouldPrompt: false };
}

/** Return an updated peer record with classic_bt marked as paired/available. */
export function applyClassicBtBondToPeer(peer: MeshPeer): MeshPeer {
  const transports: MeshTransportKind[] = peer.transports.includes("classic_bt")
    ? peer.transports
    : [...peer.transports, "classic_bt"];
  return {
    ...peer,
    pairedClassicBt: true,
    transports,
  };
}

/** Pick preferred transport when available on peer, otherwise fastest enabled transport. */
export function choosePeerTransport(
  peer: MeshPeer | undefined,
  settings: MeshSettings,
  preferred?: MeshTransportKind,
): MeshTransportKind | null {
  if (!peer) return null;
  if (preferred && peer.transports.includes(preferred)) {
    return preferred;
  }
  return selectFastestTransport(peer, settingsToEnabledMap(settings));
}

/** Select peers to forward a relayed envelope to (excluding the peer it arrived from). */
export function selectRelayTargetPeers(
  peers: Iterable<MeshPeer>,
  fromPeerId: string,
): MeshPeer[] {
  const targets: MeshPeer[] = [];
  for (const peer of peers) {
    if (peer.peerId !== fromPeerId) targets.push(peer);
  }
  return targets;
}
