/**
 * Live host context shared by MeshRelayService modules.
 * Mutable state is accessed strictly via getters/setters so modules never hold stale copies.
 */
import type { IMeshRelayStore } from "../../db/mesh-relay-store";
import type { IMessageStore } from "../../db/message-store";
import type { LocalMessage } from "../../db/types";
import type { MeshMediaTransferManager } from "../mesh-media-transfer";
import type {
  MeshCapabilities,
  MeshMediaManifest,
  MeshPeer,
  MeshSettings,
  MeshTransport,
  MeshTransportStatus,
} from "../mesh-types";
import type { PeerRateLimiter } from "./routing-and-rate-limit";
import type { SentToPeerTracker } from "./seen-and-dedup";
import type { MeshRouteEntry, MeshServiceSnapshot } from "./types";

export interface MeshRelayHost {
  readonly transport: MeshTransport;
  readonly store: IMeshRelayStore;
  readonly messageStore?: Pick<IMessageStore, "getByClientId" | "insert" | "updateStatus">;
  readonly isTombstoned?: (clientMessageId: string) => Promise<boolean>;
  readonly mediaManager: MeshMediaTransferManager;
  readonly incomingMediaDir: string;
  readonly powDifficultyBits: number;
  readonly rateLimiter: PeerRateLimiter;
  readonly resolveRoutesFn?: () => Promise<MeshRouteEntry[]>;
  readonly onIncomingMessage?: (message: LocalMessage) => void;
  readonly onIncomingMediaComplete?: (info: {
    transferId: string;
    destUri: string;
    manifest: MeshMediaManifest;
  }) => void;
  readonly nowMs: () => number;

  readonly routes: Map<string, MeshRouteEntry>;
  readonly peers: Map<string, MeshPeer>;
  readonly sentToPeer: SentToPeerTracker;
  readonly mediaRouteByTransfer: Map<string, { sharedSecret: Uint8Array; peerId: string }>;
  readonly listeners: Set<(snapshot: MeshServiceSnapshot) => void>;
  readonly unsubs: (() => void)[];

  getSettings(): MeshSettings;
  setSettings(next: MeshSettings): void;
  isSettingsLoaded(): boolean;
  setSettingsLoaded(loaded: boolean): void;
  isServerReachable(): boolean;
  setServerReachable(reachable: boolean): void;
  isManualOverrideActive(): boolean;
  setManualOverrideActive(active: boolean): void;
  isActive(): boolean;
  setActive(active: boolean): void;
  isInitialized(): boolean;
  setInitialized(initialized: boolean): void;
  getCachedCapabilities(): MeshCapabilities | null;
  setCachedCapabilities(capabilities: MeshCapabilities | null): void;
  getLastTransportStatus(): MeshTransportStatus;
  setLastTransportStatus(status: MeshTransportStatus): void;
}

export function getMeshSnapshot(host: MeshRelayHost): MeshServiceSnapshot {
  return {
    settings: { ...host.getSettings() },
    active: host.isActive(),
    serverReachable: host.isServerReachable(),
    manualOverrideActive: host.isManualOverrideActive(),
    peers: Array.from(host.peers.values()),
    transportStatus: { ...host.getLastTransportStatus() },
  };
}

export function emitMeshSnapshot(host: MeshRelayHost): void {
  const snap = getMeshSnapshot(host);
  for (const listener of host.listeners) {
    try {
      listener(snap);
    } catch {
      // Isolate subscriber errors
    }
  }
}

