import { DEFAULT_POW_DIFFICULTY_BITS } from "./mesh-envelope";
import { InMemoryMeshFileIO, MeshMediaTransferManager } from "./mesh-media-transfer";
import {
  DEFAULT_MESH_SETTINGS,
  type MeshCapabilities,
  type MeshMediaManifest,
  type MeshPacketEvent,
  type MeshPeer,
  type MeshSettings,
  type MeshTransport,
  type MeshTransportKind,
  type MeshTransportStatus,
} from "./mesh-types";
import type { IMeshRelayStore, MeshRelayStats } from "../db/mesh-relay-store";
import type { IMessageStore } from "../db/message-store";
import type { LocalMessage } from "../db/types";
import { getMeshSnapshot, type MeshRelayHost } from "./relay/host";
import { handleIncomingPacket } from "./relay/inbound-handler";
import {
  disposeMeshRelay,
  initializeMeshRelay,
  loadMeshSettings,
  setManualOverride as setManualOverrideImpl,
  setServerReachability,
  shouldRadiosBeRunning as shouldRadiosBeRunningImpl,
  stopMeshRelay,
  updateMeshSettings,
} from "./relay/lifecycle";
import {
  checkBleMediaSpeedup as checkBleMediaSpeedupImpl,
  makeBluetoothDiscoverable as makeBluetoothDiscoverableImpl,
  refreshMeshPeers,
  upgradePeerToClassicBt as upgradePeerToClassicBtImpl,
} from "./relay/peer-transport";
import { PeerRateLimiter } from "./relay/routing-and-rate-limit";
import { SentToPeerTracker } from "./relay/seen-and-dedup";
import {
  sendDeliveryReceipt as sendDeliveryReceiptImpl,
  sendDiagnosticsPing as sendDiagnosticsPingImpl,
  sendDirectText as sendDirectTextImpl,
  sendGroupText as sendGroupTextImpl,
  sendMedia as sendMediaImpl,
} from "./relay/send-paths";
import type {
  MeshBleSpeedupCheck,
  MeshDiagnosticsPingResult,
  MeshInnerReceiptPayload,
  MeshInnerTextPayload,
  MeshRelayServiceOptions,
  MeshRouteEntry,
  MeshServiceSnapshot,
} from "./relay/types";

export type {
  MeshBleSpeedupCheck,
  MeshDiagnosticsPingResult,
  MeshInnerReceiptPayload,
  MeshInnerTextPayload,
  MeshRelayServiceOptions,
  MeshRouteEntry,
  MeshServiceSnapshot,
};

export class MeshRelayService {
  private readonly transport: MeshTransport;
  private readonly store: IMeshRelayStore;
  private readonly messageStore?: Pick<IMessageStore, "getByClientId" | "insert" | "updateStatus">;
  private readonly isTombstoned?: (clientMessageId: string) => Promise<boolean>;
  private readonly mediaManager: MeshMediaTransferManager;
  private readonly incomingMediaDir: string;
  private readonly powDifficultyBits: number;
  private readonly rateLimiter: PeerRateLimiter;
  private readonly resolveRoutesFn?: () => Promise<MeshRouteEntry[]>;
  private readonly onIncomingMessage?: (message: LocalMessage) => void;
  private readonly onIncomingMediaComplete?: (info: {
    transferId: string;
    destUri: string;
    manifest: MeshMediaManifest;
  }) => void;
  private readonly nowMs: () => number;

  private settings: MeshSettings = { ...DEFAULT_MESH_SETTINGS };
  private settingsLoaded = false;
  private serverReachable = true;
  private manualOverrideActive = false;
  private active = false;
  private initialized = false;
  private cachedCapabilities: MeshCapabilities | null = null;

  private readonly routes = new Map<string, MeshRouteEntry>();
  private readonly peers = new Map<string, MeshPeer>();
  private readonly sentToPeer = new SentToPeerTracker();
  private readonly mediaRouteByTransfer = new Map<
    string,
    { sharedSecret: Uint8Array; peerId: string }
  >();
  private readonly listeners = new Set<(snapshot: MeshServiceSnapshot) => void>();
  private readonly unsubs: (() => void)[] = [];

  private lastTransportStatus: MeshTransportStatus = {
    running: false,
    activeTransports: [],
    peerCount: 0,
  };

  private readonly host: MeshRelayHost;

  constructor(options: MeshRelayServiceOptions) {
    this.transport = options.transport;
    this.store = options.store;
    this.messageStore = options.messageStore;
    this.isTombstoned = options.isTombstoned;
    this.incomingMediaDir = options.incomingMediaDir ?? "mesh-incoming";
    this.powDifficultyBits = options.powDifficultyBits ?? DEFAULT_POW_DIFFICULTY_BITS;
    this.rateLimiter = new PeerRateLimiter(
      options.maxPacketsPerPeerPerWindow ?? 120,
      options.rateWindowMs ?? 10_000,
    );
    this.resolveRoutesFn = options.resolveRoutes;
    this.onIncomingMessage = options.onIncomingMessage;
    this.onIncomingMediaComplete = options.onIncomingMediaComplete;
    this.nowMs = options.nowMs ?? (() => Date.now());
    this.mediaManager = new MeshMediaTransferManager(
      options.fileIO ?? new InMemoryMeshFileIO(),
      { maxRelayMediaBytes: DEFAULT_MESH_SETTINGS.relayMediaMaxBytes },
    );

    this.host = {
      transport: this.transport,
      store: this.store,
      messageStore: this.messageStore,
      isTombstoned: this.isTombstoned,
      mediaManager: this.mediaManager,
      incomingMediaDir: this.incomingMediaDir,
      powDifficultyBits: this.powDifficultyBits,
      rateLimiter: this.rateLimiter,
      resolveRoutesFn: this.resolveRoutesFn,
      onIncomingMessage: this.onIncomingMessage,
      onIncomingMediaComplete: this.onIncomingMediaComplete,
      nowMs: this.nowMs,
      routes: this.routes,
      peers: this.peers,
      sentToPeer: this.sentToPeer,
      mediaRouteByTransfer: this.mediaRouteByTransfer,
      listeners: this.listeners,
      unsubs: this.unsubs,
      getSettings: () => this.settings,
      setSettings: (next) => {
        this.settings = next;
      },
      isSettingsLoaded: () => this.settingsLoaded,
      setSettingsLoaded: (loaded) => {
        this.settingsLoaded = loaded;
      },
      isServerReachable: () => this.serverReachable,
      setServerReachable: (reachable) => {
        this.serverReachable = reachable;
      },
      isManualOverrideActive: () => this.manualOverrideActive,
      setManualOverrideActive: (active) => {
        this.manualOverrideActive = active;
      },
      isActive: () => this.active,
      setActive: (active) => {
        this.active = active;
      },
      isInitialized: () => this.initialized,
      setInitialized: (initialized) => {
        this.initialized = initialized;
      },
      getCachedCapabilities: () => this.cachedCapabilities,
      setCachedCapabilities: (capabilities) => {
        this.cachedCapabilities = capabilities;
      },
      getLastTransportStatus: () => this.lastTransportStatus,
      setLastTransportStatus: (status) => {
        this.lastTransportStatus = status;
      },
    };
  }

  /** Loads persisted MeshSettings and binds transport event listeners. */
  initialize(): Promise<MeshSettings> {
    return initializeMeshRelay(this.host);
  }

  stop(): Promise<void> {
    return stopMeshRelay(this.host);
  }

  dispose(): Promise<void> {
    return disposeMeshRelay(this.host);
  }

  registerRoute(route: MeshRouteEntry): void {
    this.routes.set(route.conversationId, route);
  }

  unregisterRoute(conversationId: string): void {
    this.routes.delete(conversationId);
  }

  getSettings(): MeshSettings {
    return { ...this.settings };
  }

  loadSettings(): Promise<MeshSettings> {
    return loadMeshSettings(this.host);
  }

  updateSettings(patch: Partial<MeshSettings>): Promise<MeshSettings> {
    return updateMeshSettings(this.host, patch);
  }

  onServerReachabilityChanged(reachable: boolean): Promise<void> {
    return setServerReachability(this.host, reachable);
  }

  setManualOverride(active: boolean): Promise<void> {
    return setManualOverrideImpl(this.host, active);
  }

  shouldRadiosBeRunning(): boolean {
    return shouldRadiosBeRunningImpl(this.host);
  }

  isActive(): boolean {
    return this.active;
  }

  isServerReachable(): boolean {
    return this.serverReachable;
  }

  getPeers(): MeshPeer[] {
    return Array.from(this.peers.values());
  }

  refreshPeers(): Promise<MeshPeer[]> {
    return refreshMeshPeers(this.host);
  }

  async getCapabilities(): Promise<MeshCapabilities> {
    const cap = await this.transport.getCapabilities();
    this.cachedCapabilities = cap;
    return cap;
  }

  getStatus(): Promise<MeshTransportStatus> {
    return this.transport.getStatus();
  }

  getStats(): Promise<MeshRelayStats> {
    return this.store.getStats(this.nowMs());
  }

  getMediaManager(): MeshMediaTransferManager {
    return this.mediaManager;
  }

  getSnapshot(): MeshServiceSnapshot {
    return getMeshSnapshot(this.host);
  }

  subscribe(listener: (snapshot: MeshServiceSnapshot) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /**
   * Checks whether sending media right now would use an unpaired BLE-only link
   * and therefore should display the BLE speed-up pairing popup.
   */
  checkBleMediaSpeedup(peerId?: string): MeshBleSpeedupCheck {
    return checkBleMediaSpeedupImpl(this.host, peerId);
  }

  /**
   * Requests Classic Bluetooth pairing with a peer and upgrades any active
   * outgoing BLE media transfers for that peer to Classic Bluetooth RFCOMM.
   */
  upgradePeerToClassicBt(peerId: string): Promise<boolean> {
    return upgradePeerToClassicBtImpl(this.host, peerId);
  }

  makeBluetoothDiscoverable(seconds = 120): Promise<boolean> {
    return makeBluetoothDiscoverableImpl(this.host, seconds);
  }

  /**
   * Sends an encrypted 1:1 text message over mesh (stored in mesh_relay_queue as isOwn=true
   * and pushed immediately to all discovered peers).
   */
  sendDirectText(params: {
    conversationId: string;
    clientMessageId: string;
    senderUserId: string;
    senderDeviceId: string;
    sharedSecret: Uint8Array;
    payloadBytes: Uint8Array;
    createdAt?: number;
    maxHops?: number;
    ttlSeconds?: number;
  }): Promise<{ envelopeIdHex: string; sentToPeers: string[] }> {
    return sendDirectTextImpl(this.host, params);
  }

  /**
   * Sends an encrypted group text message over mesh (full parity with 1:1 direct text).
   */
  sendGroupText(params: {
    groupId: string;
    clientMessageId: string;
    senderUserId: string;
    senderDeviceId: string;
    sharedSecret: Uint8Array;
    payloadBytes: Uint8Array;
    createdAt?: number;
    maxHops?: number;
    ttlSeconds?: number;
  }): Promise<{ envelopeIdHex: string; sentToPeers: string[] }> {
    return sendGroupTextImpl(this.host, params);
  }

  sendDeliveryReceipt(params: {
    conversationId: string;
    clientMessageId: string;
    sharedSecret: Uint8Array;
  }): Promise<{ envelopeIdHex: string; sentToPeers: string[] }> {
    return sendDeliveryReceiptImpl(this.host, params);
  }

  /**
   * Streams an unlimited-size encrypted media file to a peer in resumable 64 KiB chunks.
   * Automatically picks the fastest available transport (LAN > Wi-Fi Direct > Classic BT > BLE)
   * and respects mid-transfer upgrades (e.g. BLE -> Classic BT after user pairs).
   */
  sendMedia(params: {
    peerId: string;
    sharedSecret: Uint8Array;
    transferId: string;
    sourceUri: string;
    fileName: string;
    mimeType: string;
    chunkSize?: number;
  }): Promise<{
    transferId: string;
    manifest: MeshMediaManifest;
    transportsUsed: MeshTransportKind[];
    chunksSent: number;
  }> {
    return sendMediaImpl(this.host, params);
  }

  /** Sends a lightweight diagnostic ping packet to measure transport & latency. */
  sendDiagnosticsPing(peerId: string): Promise<MeshDiagnosticsPingResult> {
    return sendDiagnosticsPingImpl(this.host, peerId);
  }

  purgeExpired(): Promise<{ removedQueue: number; removedSeen: number }> {
    return this.store.purgeExpired(this.nowMs());
  }

  /** Exposed for deterministic tests as well as transport listener. */
  handleIncomingPacket(event: MeshPacketEvent): Promise<void> {
    return handleIncomingPacket(this.host, event);
  }
}

