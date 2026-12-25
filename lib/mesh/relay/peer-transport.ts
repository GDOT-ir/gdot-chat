/**
 * Peer transport selection, gossip, refresh, BLE speed-up checks, pairing, and transfer upgrades.
 */
import type { MeshPeer, MeshTransportKind } from "../mesh-types";
import { emitMeshSnapshot, type MeshRelayHost } from "./host";
import {
  applyClassicBtBondToPeer,
  choosePeerTransport,
  evaluateBleMediaSpeedup,
} from "./routing-and-rate-limit";
import type { MeshBleSpeedupCheck } from "./types";

export async function refreshMeshPeers(host: MeshRelayHost): Promise<MeshPeer[]> {
  const list = await host.transport.getPeers();
  host.peers.clear();
  for (const p of list) host.peers.set(p.peerId, p);
  emitMeshSnapshot(host);
  return list;
}

export function checkBleMediaSpeedup(host: MeshRelayHost, peerId?: string): MeshBleSpeedupCheck {
  return evaluateBleMediaSpeedup({
    active: host.isActive(),
    settings: host.getSettings(),
    capabilities: host.getCachedCapabilities(),
    peers: host.peers,
    peerId,
  });
}

export async function upgradePeerToClassicBt(
  host: MeshRelayHost,
  peerId: string,
): Promise<boolean> {
  const ok = await host.transport.requestClassicPair(peerId);
  if (ok) {
    const existing = host.peers.get(peerId);
    if (existing) host.peers.set(peerId, applyClassicBtBondToPeer(existing));
    upgradeActiveTransfersForPeer(host, peerId, "classic_bt");
    emitMeshSnapshot(host);
  }
  return ok;
}

export async function makeBluetoothDiscoverable(
  host: MeshRelayHost,
  seconds = 120,
): Promise<boolean> {
  if (!host.transport.makeDiscoverable) return false;
  return host.transport.makeDiscoverable(seconds);
}

export async function sendDirectToPeer(
  host: MeshRelayHost,
  peerId: string,
  data: Uint8Array,
  preferred?: MeshTransportKind,
): Promise<MeshTransportKind> {
  const chosen = choosePeerTransport(host.peers.get(peerId), host.getSettings(), preferred);
  if (chosen) {
    await host.transport.sendPacket(peerId, chosen, data);
    return chosen;
  }
  return host.transport.sendBestEffort(peerId, data);
}

export async function gossipToPeer(host: MeshRelayHost, peerId: string): Promise<void> {
  if (!host.isActive()) return;
  const queued = await host.store.listQueued(host.nowMs());
  for (const item of host.sentToPeer.filterUnsent(peerId, queued)) {
    try {
      await sendDirectToPeer(host, peerId, item.envelopeBlob);
      host.sentToPeer.mark(peerId, item.envelopeId);
    } catch {
      break;
    }
  }
}

export function upgradeActiveTransfersForPeer(
  host: MeshRelayHost,
  peerId: string,
  nextTransport: MeshTransportKind,
): void {
  for (const [transferId, meta] of host.mediaRouteByTransfer.entries()) {
    if (meta.peerId !== peerId) continue;
    const out = host.mediaManager.getOutgoingTransfer(transferId);
    if (out && !out.completed) {
      host.mediaManager.upgradeTransferTransport(transferId, nextTransport);
      void host.store
        .getMediaTransfer(transferId)
        .then((rec) => {
          if (!rec) return;
          return host.store.upsertMediaTransfer({
            ...rec,
            activeTransport: nextTransport,
            updatedAt: host.nowMs(),
          });
        })
        .catch(() => undefined);
    }
  }
}

