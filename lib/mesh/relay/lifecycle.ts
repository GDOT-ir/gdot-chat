/**
 * MeshRelayService lifecycle: initialize, stop, dispose, settings updates, reachability, and reconciliation.
 */
import type { MeshSettings } from "../mesh-types";
import { emitMeshSnapshot, type MeshRelayHost } from "./host";
import { handleIncomingPacket } from "./inbound-handler";
import { gossipToPeer, upgradeActiveTransfersForPeer } from "./peer-transport";
import {
  applyClassicBtBondToPeer,
  shouldRadiosBeRunning as shouldRadiosBeRunningPure,
} from "./routing-and-rate-limit";

export function shouldRadiosBeRunning(host: MeshRelayHost): boolean {
  return shouldRadiosBeRunningPure({
    settings: host.getSettings(),
    serverReachable: host.isServerReachable(),
    manualOverrideActive: host.isManualOverrideActive(),
  });
}

export async function reconcileTransportState(host: MeshRelayHost): Promise<void> {
  if (shouldRadiosBeRunning(host)) {
    await host.transport.start(host.getSettings());
    host.setActive(true);
    host.setLastTransportStatus(await host.transport.getStatus());
    const existingPeers = await host.transport.getPeers();
    host.peers.clear();
    for (const p of existingPeers) host.peers.set(p.peerId, p);
    for (const p of existingPeers) {
      await gossipToPeer(host, p.peerId).catch(() => undefined);
    }
  } else if (host.isActive()) {
    await host.transport.stop();
    host.setActive(false);
    host.setLastTransportStatus({ running: false, activeTransports: [], peerCount: 0 });
    host.peers.clear();
    host.sentToPeer.clearAll();
  }
}

export async function initializeMeshRelay(host: MeshRelayHost): Promise<MeshSettings> {
  if (!host.isSettingsLoaded()) {
    const loaded = await host.store.getSettings();
    host.setSettings(loaded);
    host.mediaManager.getRelayCache().setMaxRelayBytes(loaded.relayMediaMaxBytes);
    host.setSettingsLoaded(true);
  }
  if (!host.getCachedCapabilities()) {
    host.setCachedCapabilities(await host.transport.getCapabilities().catch(() => null));
  }
  if (!host.isInitialized()) {
    host.setInitialized(true);
    host.unsubs.push(
      host.transport.onPeerFound((peer) => {
        host.peers.set(peer.peerId, peer);
        emitMeshSnapshot(host);
        void gossipToPeer(host, peer.peerId).catch(() => undefined);
      }),
      host.transport.onPeerLost((peerId) => {
        host.peers.delete(peerId);
        host.sentToPeer.clearPeer(peerId);
        emitMeshSnapshot(host);
      }),
      host.transport.onPacketReceived((event) => {
        void handleIncomingPacket(host, event).catch(() => undefined);
      }),
      host.transport.onPairStateChanged((event) => {
        if (event.state === "bonded") {
          const existing = host.peers.get(event.peerId);
          if (existing) host.peers.set(event.peerId, applyClassicBtBondToPeer(existing));
          upgradeActiveTransfersForPeer(host, event.peerId, "classic_bt");
          emitMeshSnapshot(host);
        }
      }),
      host.transport.onTransportStatusChanged((status) => {
        host.setLastTransportStatus(status);
        host.setActive(status.running);
        emitMeshSnapshot(host);
      }),
    );
  }
  await reconcileTransportState(host);
  return { ...host.getSettings() };
}

export async function stopMeshRelay(host: MeshRelayHost): Promise<void> {
  if (host.isActive()) {
    await host.transport.stop();
    host.setActive(false);
    host.setLastTransportStatus({ running: false, activeTransports: [], peerCount: 0 });
  }
  host.peers.clear();
  host.sentToPeer.clearAll();
  emitMeshSnapshot(host);
}

export async function disposeMeshRelay(host: MeshRelayHost): Promise<void> {
  await stopMeshRelay(host);
  while (host.unsubs.length > 0) {
    host.unsubs.pop()?.();
  }
  host.setInitialized(false);
}

export async function loadMeshSettings(host: MeshRelayHost): Promise<MeshSettings> {
  const loaded = await host.store.getSettings();
  host.setSettings(loaded);
  host.setSettingsLoaded(true);
  host.mediaManager.getRelayCache().setMaxRelayBytes(loaded.relayMediaMaxBytes);
  return { ...loaded };
}

export async function updateMeshSettings(
  host: MeshRelayHost,
  patch: Partial<MeshSettings>,
): Promise<MeshSettings> {
  if (!host.isSettingsLoaded()) {
    host.setSettings(await host.store.getSettings());
    host.setSettingsLoaded(true);
  }
  const next = { ...host.getSettings(), ...patch };
  host.setSettings(next);
  host.mediaManager.getRelayCache().setMaxRelayBytes(next.relayMediaMaxBytes);
  await host.store.saveSettings(next);
  await reconcileTransportState(host);
  emitMeshSnapshot(host);
  return { ...next };
}

export async function setServerReachability(
  host: MeshRelayHost,
  reachable: boolean,
): Promise<void> {
  if (host.isServerReachable() === reachable) return;
  host.setServerReachable(reachable);
  await reconcileTransportState(host);
  emitMeshSnapshot(host);
}

export async function setManualOverride(host: MeshRelayHost, active: boolean): Promise<void> {
  if (host.isManualOverrideActive() === active) return;
  host.setManualOverrideActive(active);
  await reconcileTransportState(host);
  emitMeshSnapshot(host);
}

