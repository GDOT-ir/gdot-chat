import { base64ToBytes, bytesToBase64 } from "@/lib/crypto/encoding";
import {
  canRelayMeshEnvelope,
  createMeshEnvelope,
  decodeMeshEnvelope,
  DEFAULT_MAX_HOPS,
  DEFAULT_POW_DIFFICULTY_BITS,
  DEFAULT_TTL_SECONDS,
  encodeMeshEnvelope,
  incrementEnvelopeHop,
  isMeshEnvelopeExpired,
  matchesRoutingTag,
  openMeshOuterPayload,
  verifyMeshPow,
} from "./mesh-envelope";
import {
  decodeMediaAck,
  decodeMediaChunk,
  decodeMediaManifest,
  encodeMediaAck,
  encodeMediaChunk,
  encodeMediaManifest,
  InMemoryMeshFileIO,
  MESH_MEDIA_DEFAULT_CHUNK_SIZE,
  MeshMediaTransferManager,
  type MeshFileIO,
} from "./mesh-media-transfer";
import {
  DEFAULT_MESH_SETTINGS,
  MeshEnvelopeFlags,
  selectFastestTransport,
  settingsToEnabledMap,
  shouldPromptBleSpeedup,
  type MeshCapabilities,
  type MeshEnvelope,
  type MeshMediaAck,
  type MeshMediaManifest,
  type MeshPacketEvent,
  type MeshPeer,
  type MeshSettings,
  type MeshTransport,
  type MeshTransportKind,
  type MeshTransportStatus,
} from "./mesh-types";
import {
  parseAckedBitmap,
  serializeAckedBitmap,
  type IMeshRelayStore,
  type MeshRelayStats,
} from "../db/mesh-relay-store";
import type { IMessageStore } from "../db/message-store";
import type { LocalMessage } from "../db/types";

const TEXT_ENCODER = new TextEncoder();
const TEXT_DECODER = new TextDecoder();

function bytesToHex(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i]!.toString(16).padStart(2, "0");
  }
  return out;
}

export interface MeshRouteEntry {
  /** Conversation ID (1:1 conversationId or groupId). */
  conversationId: string;
  kind: "direct" | "group";
  /** Shared contact or group secret used for hourly rotating routing tags & outer AES-GCM. */
  sharedSecret: Uint8Array;
  /** Optional custom decryptor (e.g. native libsignal 1:1 or Group Sender Key decrypt). */
  decryptInner?: (ciphertext: Uint8Array, meta: MeshInnerTextPayload) => Promise<string>;
}

export interface MeshInnerTextPayload {
  kind: "direct_text" | "group_text";
  conversationId: string;
  clientMessageId: string;
  senderUserId: string;
  senderDeviceId: string;
  /** Base64-encoded libsignal ciphertext (or UTF-8 plaintext when no inner decryptor is set). */
  bodyBase64: string;
  createdAt: number;
}

export interface MeshInnerReceiptPayload {
  kind: "delivery_receipt";
  conversationId: string;
  clientMessageId: string;
  deliveredAt: number;
}

export interface MeshBleSpeedupCheck {
  shouldPrompt: boolean;
  peerId?: string;
  peer?: MeshPeer;
}

export interface MeshDiagnosticsPingResult {
  peerId: string;
  transport: MeshTransportKind;
  sentBytes: number;
  elapsedMs: number;
}

export interface MeshServiceSnapshot {
  settings: MeshSettings;
  active: boolean;
  serverReachable: boolean;
  manualOverrideActive: boolean;
  peers: MeshPeer[];
  transportStatus: MeshTransportStatus;
}

export interface MeshRelayServiceOptions {
  transport: MeshTransport;
  store: IMeshRelayStore;
  messageStore?: Pick<IMessageStore, "getByClientId" | "insert" | "updateStatus">;
  /** Optional tombstone check for disappeared messages so expired items never resurrect over mesh. */
  isTombstoned?: (clientMessageId: string) => Promise<boolean>;
  fileIO?: MeshFileIO;
  /** Destination directory/prefix for incoming streamed media files. */
  incomingMediaDir?: string;
  /** PoW difficulty in leading zero bits (defaults to 12; tests may pass lower for speed). */
  powDifficultyBits?: number;
  /** Max inbound packets accepted from a single peer within rateWindowMs (default 120). */
  maxPacketsPerPeerPerWindow?: number;
  /** Sliding window for per-peer rate limiting in ms (default 10_000). */
  rateWindowMs?: number;
  /** Optional dynamic route resolver in addition to explicitly registered routes. */
  resolveRoutes?: () => Promise<MeshRouteEntry[]>;
  /** Called whenever a new message is delivered over mesh (after clientMessageId dedupe). */
  onIncomingMessage?: (message: LocalMessage) => void;
  /** Called whenever an incoming media transfer completes and passes SHA-256 verification. */
  onIncomingMediaComplete?: (info: {
    transferId: string;
    destUri: string;
    manifest: MeshMediaManifest;
  }) => void;
  /** Clock seam for deterministic tests. */
  nowMs?: () => number;
}

const MEDIA_FLAGS_MASK =
  MeshEnvelopeFlags.MEDIA_MANIFEST |
  MeshEnvelopeFlags.MEDIA_CHUNK |
  MeshEnvelopeFlags.MEDIA_ACK;

export class MeshRelayService {
  private readonly transport: MeshTransport;
  private readonly store: IMeshRelayStore;
  private readonly messageStore?: Pick<IMessageStore, "getByClientId" | "insert" | "updateStatus">;
  private readonly isTombstoned?: (clientMessageId: string) => Promise<boolean>;
  private readonly mediaManager: MeshMediaTransferManager;
  private readonly incomingMediaDir: string;
  private readonly powDifficultyBits: number;
  private readonly maxPacketsPerPeerPerWindow: number;
  private readonly rateWindowMs: number;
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
  private readonly sentToPeer = new Map<string, Set<string>>();
  private readonly peerRateWindows = new Map<string, number[]>();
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

  constructor(options: MeshRelayServiceOptions) {
    this.transport = options.transport;
    this.store = options.store;
    this.messageStore = options.messageStore;
    this.isTombstoned = options.isTombstoned;
    this.incomingMediaDir = options.incomingMediaDir ?? "mesh-incoming";
    this.powDifficultyBits = options.powDifficultyBits ?? DEFAULT_POW_DIFFICULTY_BITS;
    this.maxPacketsPerPeerPerWindow = options.maxPacketsPerPeerPerWindow ?? 120;
    this.rateWindowMs = options.rateWindowMs ?? 10_000;
    this.resolveRoutesFn = options.resolveRoutes;
    this.onIncomingMessage = options.onIncomingMessage;
    this.onIncomingMediaComplete = options.onIncomingMediaComplete;
    this.nowMs = options.nowMs ?? (() => Date.now());
    this.mediaManager = new MeshMediaTransferManager(
      options.fileIO ?? new InMemoryMeshFileIO(),
      { maxRelayMediaBytes: DEFAULT_MESH_SETTINGS.relayMediaMaxBytes },
    );
  }

  /** Loads persisted MeshSettings and binds transport event listeners. */
  async initialize(): Promise<MeshSettings> {
    if (!this.settingsLoaded) {
      this.settings = await this.store.getSettings();
      this.mediaManager.getRelayCache().setMaxRelayBytes(this.settings.relayMediaMaxBytes);
      this.settingsLoaded = true;
    }
    if (!this.cachedCapabilities) {
      this.cachedCapabilities = await this.transport.getCapabilities().catch(() => null);
    }
    if (!this.initialized) {
      this.initialized = true;
      this.unsubs.push(
        this.transport.onPeerFound((peer) => {
          this.peers.set(peer.peerId, peer);
          this.emitSnapshot();
          void this.gossipToPeer(peer.peerId).catch(() => undefined);
        }),
        this.transport.onPeerLost((peerId) => {
          this.peers.delete(peerId);
          this.sentToPeer.delete(peerId);
          this.emitSnapshot();
        }),
        this.transport.onPacketReceived((event) => {
          void this.handleIncomingPacket(event).catch(() => undefined);
        }),
        this.transport.onPairStateChanged((event) => {
          if (event.state === "bonded") {
            const existing = this.peers.get(event.peerId);
            if (existing) {
              const transports: MeshTransportKind[] = existing.transports.includes("classic_bt")
                ? existing.transports
                : [...existing.transports, "classic_bt"];
              this.peers.set(event.peerId, {
                ...existing,
                pairedClassicBt: true,
                transports,
              });
            }
            this.upgradeActiveTransfersForPeer(event.peerId, "classic_bt");
            this.emitSnapshot();
          }
        }),
        this.transport.onTransportStatusChanged((status) => {
          this.lastTransportStatus = status;
          this.active = status.running;
          this.emitSnapshot();
        }),
      );
    }
    await this.reconcileTransportState();
    return { ...this.settings };
  }

  async stop(): Promise<void> {
    if (this.active) {
      await this.transport.stop();
      this.active = false;
      this.lastTransportStatus = { running: false, activeTransports: [], peerCount: 0 };
    }
    this.peers.clear();
    this.sentToPeer.clear();
    this.emitSnapshot();
  }

  async dispose(): Promise<void> {
    await this.stop();
    while (this.unsubs.length > 0) {
      const fn = this.unsubs.pop();
      fn?.();
    }
    this.initialized = false;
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

  async loadSettings(): Promise<MeshSettings> {
    this.settings = await this.store.getSettings();
    this.settingsLoaded = true;
    this.mediaManager.getRelayCache().setMaxRelayBytes(this.settings.relayMediaMaxBytes);
    return { ...this.settings };
  }

  async updateSettings(patch: Partial<MeshSettings>): Promise<MeshSettings> {
    if (!this.settingsLoaded) {
      this.settings = await this.store.getSettings();
      this.settingsLoaded = true;
    }
    this.settings = { ...this.settings, ...patch };
    this.mediaManager.getRelayCache().setMaxRelayBytes(this.settings.relayMediaMaxBytes);
    await this.store.saveSettings(this.settings);
    await this.reconcileTransportState();
    this.emitSnapshot();
    return { ...this.settings };
  }

  async onServerReachabilityChanged(reachable: boolean): Promise<void> {
    if (this.serverReachable === reachable) return;
    this.serverReachable = reachable;
    await this.reconcileTransportState();
    this.emitSnapshot();
  }

  async setManualOverride(active: boolean): Promise<void> {
    if (this.manualOverrideActive === active) return;
    this.manualOverrideActive = active;
    await this.reconcileTransportState();
    this.emitSnapshot();
  }

  shouldRadiosBeRunning(): boolean {
    if (!this.settings.enabled) return false;
    if (this.settings.mode === "always_on") return true;
    // auto_fallback: off while server is reachable unless manually overridden
    return !this.serverReachable || this.manualOverrideActive;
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

  async refreshPeers(): Promise<MeshPeer[]> {
    const list = await this.transport.getPeers();
    this.peers.clear();
    for (const p of list) this.peers.set(p.peerId, p);
    this.emitSnapshot();
    return list;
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
    return {
      settings: { ...this.settings },
      active: this.active,
      serverReachable: this.serverReachable,
      manualOverrideActive: this.manualOverrideActive,
      peers: this.getPeers(),
      transportStatus: { ...this.lastTransportStatus },
    };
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
    if (!this.active || !this.settings.enabled) {
      return { shouldPrompt: false };
    }
    if (
      this.cachedCapabilities &&
      (!this.cachedCapabilities.supportsClassicPairing ||
        this.cachedCapabilities.classicBt === false ||
        !this.cachedCapabilities.supportedTransports.includes("classic_bt"))
    ) {
      return { shouldPrompt: false };
    }
    const enabledMap = settingsToEnabledMap(this.settings);
    if (peerId) {
      const peer = this.peers.get(peerId);
      if (!peer) return { shouldPrompt: false };
      if (shouldPromptBleSpeedup(peer, true, enabledMap)) {
        return { shouldPrompt: true, peerId: peer.peerId, peer };
      }
      return { shouldPrompt: false };
    }
    for (const peer of this.peers.values()) {
      if (shouldPromptBleSpeedup(peer, true, enabledMap)) {
        return { shouldPrompt: true, peerId: peer.peerId, peer };
      }
    }
    return { shouldPrompt: false };
  }

  /**
   * Requests Classic Bluetooth pairing with a peer and upgrades any active
   * outgoing BLE media transfers for that peer to Classic Bluetooth RFCOMM.
   */
  async upgradePeerToClassicBt(peerId: string): Promise<boolean> {
    const ok = await this.transport.requestClassicPair(peerId);
    if (ok) {
      const existing = this.peers.get(peerId);
      if (existing) {
        const transports: MeshTransportKind[] = existing.transports.includes("classic_bt")
          ? existing.transports
          : [...existing.transports, "classic_bt"];
        this.peers.set(peerId, {
          ...existing,
          pairedClassicBt: true,
          transports,
        });
      }
      this.upgradeActiveTransfersForPeer(peerId, "classic_bt");
      this.emitSnapshot();
    }
    return ok;
  }

  async makeBluetoothDiscoverable(seconds = 120): Promise<boolean> {
    if (!this.transport.makeDiscoverable) return false;
    return this.transport.makeDiscoverable(seconds);
  }

  /**
   * Sends an encrypted 1:1 text message over mesh (stored in mesh_relay_queue as isOwn=true
   * and pushed immediately to all discovered peers).
   */
  async sendDirectText(params: {
    conversationId: string;
    clientMessageId: string;
    senderUserId: string;
    senderDeviceId: string;
    sharedSecret: Uint8Array;
    /** Encrypted libsignal ciphertext bytes or UTF-8 plaintext bytes. */
    payloadBytes: Uint8Array;
    createdAt?: number;
    maxHops?: number;
    ttlSeconds?: number;
  }): Promise<{ envelopeIdHex: string; sentToPeers: string[] }> {
    const createdAt = params.createdAt ?? this.nowMs();
    const inner: MeshInnerTextPayload = {
      kind: "direct_text",
      conversationId: params.conversationId,
      clientMessageId: params.clientMessageId,
      senderUserId: params.senderUserId,
      senderDeviceId: params.senderDeviceId,
      bodyBase64: bytesToBase64(params.payloadBytes),
      createdAt,
    };
    return this.sendOwnEnvelope({
      flags: MeshEnvelopeFlags.DIRECT_TEXT,
      sharedSecret: params.sharedSecret,
      innerBytes: TEXT_ENCODER.encode(JSON.stringify(inner)),
      isMedia: false,
      maxHops: params.maxHops,
      ttlSeconds: params.ttlSeconds,
    });
  }

  /**
   * Sends an encrypted group text message over mesh (full parity with 1:1 direct text).
   */
  async sendGroupText(params: {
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
    const createdAt = params.createdAt ?? this.nowMs();
    const inner: MeshInnerTextPayload = {
      kind: "group_text",
      conversationId: params.groupId,
      clientMessageId: params.clientMessageId,
      senderUserId: params.senderUserId,
      senderDeviceId: params.senderDeviceId,
      bodyBase64: bytesToBase64(params.payloadBytes),
      createdAt,
    };
    return this.sendOwnEnvelope({
      flags: MeshEnvelopeFlags.GROUP_TEXT,
      sharedSecret: params.sharedSecret,
      innerBytes: TEXT_ENCODER.encode(JSON.stringify(inner)),
      isMedia: false,
      maxHops: params.maxHops,
      ttlSeconds: params.ttlSeconds,
    });
  }

  async sendDeliveryReceipt(params: {
    conversationId: string;
    clientMessageId: string;
    sharedSecret: Uint8Array;
  }): Promise<{ envelopeIdHex: string; sentToPeers: string[] }> {
    const inner: MeshInnerReceiptPayload = {
      kind: "delivery_receipt",
      conversationId: params.conversationId,
      clientMessageId: params.clientMessageId,
      deliveredAt: this.nowMs(),
    };
    return this.sendOwnEnvelope({
      flags: MeshEnvelopeFlags.DELIVERY_RECEIPT,
      sharedSecret: params.sharedSecret,
      innerBytes: TEXT_ENCODER.encode(JSON.stringify(inner)),
      isMedia: false,
    });
  }

  /**
   * Streams an unlimited-size encrypted media file to a peer in resumable 64 KiB chunks.
   * Automatically picks the fastest available transport (LAN > Wi-Fi Direct > Classic BT > BLE)
   * and respects mid-transfer upgrades (e.g. BLE -> Classic BT after user pairs).
   */
  async sendMedia(params: {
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
    const peer = this.peers.get(params.peerId);
    const enabledMap = settingsToEnabledMap(this.settings);
    const initialTransport: MeshTransportKind =
      (peer ? selectFastestTransport(peer, enabledMap) : null) ?? "ble";

    const transfer = await this.mediaManager.prepareOutgoingTransfer({
      transferId: params.transferId,
      peerId: params.peerId,
      sourceUri: params.sourceUri,
      fileName: params.fileName,
      mimeType: params.mimeType,
      initialTransport,
      chunkSize: params.chunkSize ?? MESH_MEDIA_DEFAULT_CHUNK_SIZE,
      isRelayed: false,
    });

    this.mediaRouteByTransfer.set(params.transferId, {
      sharedSecret: params.sharedSecret,
      peerId: params.peerId,
    });

    await this.store.upsertMediaTransfer({
      transferId: params.transferId,
      direction: "outgoing",
      peerId: params.peerId,
      filePath: params.sourceUri,
      fileSha256: transfer.manifest.fileSha256Hex,
      totalBytes: transfer.manifest.totalBytes,
      chunkSize: transfer.manifest.chunkSize,
      totalChunks: transfer.manifest.totalChunks,
      ackedBitmap: "",
      activeTransport: initialTransport,
      state: "transferring",
      updatedAt: this.nowMs(),
    });

    // Send manifest envelope first
    const manifestEnv = createMeshEnvelope({
      flags: MeshEnvelopeFlags.MEDIA_MANIFEST,
      sharedSecret: params.sharedSecret,
      innerPayload: encodeMediaManifest(transfer.manifest),
      createdAt: Math.floor(this.nowMs() / 1000),
      difficultyBits: this.powDifficultyBits,
    });
    await this.sendDirectToPeer(params.peerId, encodeMeshEnvelope(manifestEnv), transfer.activeTransport);

    // Stream chunks one by one from disk, picking up any mid-transfer transport upgrade
    let chunksSent = 0;
    for (let idx = 0; idx < transfer.manifest.totalChunks; idx++) {
      if (transfer.ackedChunks.has(idx)) continue;
      const current = this.mediaManager.getOutgoingTransfer(params.transferId);
      if (!current || current.paused) break;

      const latestPeer = this.peers.get(params.peerId);
      const fastest = latestPeer ? selectFastestTransport(latestPeer, enabledMap) : null;
      if (fastest && fastest !== current.activeTransport) {
        this.mediaManager.upgradeTransferTransport(params.transferId, fastest);
      }

      const chunk = await this.mediaManager.readOutgoingChunk(params.transferId, idx);
      const chunkEnv = createMeshEnvelope({
        flags: MeshEnvelopeFlags.MEDIA_CHUNK,
        sharedSecret: params.sharedSecret,
        innerPayload: encodeMediaChunk(chunk),
        createdAt: Math.floor(this.nowMs() / 1000),
        difficultyBits: this.powDifficultyBits,
      });
      await this.sendDirectToPeer(
        params.peerId,
        encodeMeshEnvelope(chunkEnv),
        current.activeTransport,
      );
      chunksSent++;
    }

    const finalTransfer = this.mediaManager.getOutgoingTransfer(params.transferId);
    return {
      transferId: params.transferId,
      manifest: transfer.manifest,
      transportsUsed: finalTransfer ? [...finalTransfer.transportHistory] : [initialTransport],
      chunksSent,
    };
  }

  /** Sends a lightweight diagnostic ping packet to measure transport & latency. */
  async sendDiagnosticsPing(peerId: string): Promise<MeshDiagnosticsPingResult> {
    const start = this.nowMs();
    const secret = TEXT_ENCODER.encode("gdot-mesh-diagnostics-ping");
    const env = createMeshEnvelope({
      flags: MeshEnvelopeFlags.GOSSIP_INV,
      sharedSecret: secret,
      innerPayload: TEXT_ENCODER.encode(JSON.stringify({ ping: start })),
      maxHops: 1,
      ttlSeconds: 60,
      createdAt: Math.floor(start / 1000),
      difficultyBits: Math.min(this.powDifficultyBits, 4),
    });
    const encoded = encodeMeshEnvelope(env);
    const transport = await this.transport.sendBestEffort(peerId, encoded);
    const elapsedMs = Math.max(0, this.nowMs() - start);
    return { peerId, transport, sentBytes: encoded.byteLength, elapsedMs };
  }

  async purgeExpired(): Promise<{ removedQueue: number; removedSeen: number }> {
    return this.store.purgeExpired(this.nowMs());
  }

  // --- Internal helpers ---

  private async reconcileTransportState(): Promise<void> {
    const shouldRun = this.shouldRadiosBeRunning();
    if (shouldRun) {
      await this.transport.start(this.settings);
      this.active = true;
      this.lastTransportStatus = await this.transport.getStatus();
      const existingPeers = await this.transport.getPeers();
      this.peers.clear();
      for (const p of existingPeers) {
        this.peers.set(p.peerId, p);
      }
      for (const p of existingPeers) {
        await this.gossipToPeer(p.peerId).catch(() => undefined);
      }
    } else if (this.active) {
      await this.transport.stop();
      this.active = false;
      this.lastTransportStatus = { running: false, activeTransports: [], peerCount: 0 };
      this.peers.clear();
      this.sentToPeer.clear();
    }
  }

  private async sendOwnEnvelope(params: {
    flags: number;
    sharedSecret: Uint8Array;
    innerBytes: Uint8Array;
    isMedia: boolean;
    maxHops?: number;
    ttlSeconds?: number;
  }): Promise<{ envelopeIdHex: string; sentToPeers: string[] }> {
    const nowMs = this.nowMs();
    const nowSec = Math.floor(nowMs / 1000);
    const ttlSeconds = params.ttlSeconds ?? DEFAULT_TTL_SECONDS;
    const maxHops = params.maxHops ?? DEFAULT_MAX_HOPS;

    const envelope = createMeshEnvelope({
      flags: params.flags,
      sharedSecret: params.sharedSecret,
      innerPayload: params.innerBytes,
      maxHops,
      ttlSeconds,
      createdAt: nowSec,
      difficultyBits: this.powDifficultyBits,
    });
    const encoded = encodeMeshEnvelope(envelope);
    const envelopeIdHex = bytesToHex(envelope.envelopeId);
    const expiresAtMs = (nowSec + ttlSeconds) * 1000;

    await this.store.markSeen(envelopeIdHex, nowMs, expiresAtMs);
    await this.store.enqueue(
      {
        envelopeId: envelopeIdHex,
        isOwn: true,
        isMedia: params.isMedia,
        byteSize: encoded.byteLength,
        hopCount: envelope.hopCount,
        maxHops: envelope.maxHops,
        expiresAt: expiresAtMs,
        createdAt: nowMs,
        envelopeBlob: encoded,
        status: "queued",
      },
      {
        relayTextMaxBytes: this.settings.relayTextMaxBytes,
        relayMediaMaxBytes: this.settings.relayMediaMaxBytes,
      },
    );

    const sentToPeers: string[] = [];
    if (this.active) {
      for (const peer of this.peers.values()) {
        try {
          await this.sendDirectToPeer(peer.peerId, encoded);
          this.markSentToPeer(peer.peerId, envelopeIdHex);
          sentToPeers.push(peer.peerId);
        } catch {
          // Peer may have moved out of range; remains queued for next peer.
        }
      }
    }

    return { envelopeIdHex, sentToPeers };
  }

  private async sendDirectToPeer(
    peerId: string,
    data: Uint8Array,
    preferred?: MeshTransportKind,
  ): Promise<MeshTransportKind> {
    const peer = this.peers.get(peerId);
    const enabledMap = settingsToEnabledMap(this.settings);
    if (preferred && peer && peer.transports.includes(preferred)) {
      await this.transport.sendPacket(peerId, preferred, data);
      return preferred;
    }
    const fastest = peer ? selectFastestTransport(peer, enabledMap) : null;
    if (fastest) {
      await this.transport.sendPacket(peerId, fastest, data);
      return fastest;
    }
    return this.transport.sendBestEffort(peerId, data);
  }

  private markSentToPeer(peerId: string, envelopeIdHex: string): void {
    let set = this.sentToPeer.get(peerId);
    if (!set) {
      set = new Set();
      this.sentToPeer.set(peerId, set);
    }
    set.add(envelopeIdHex);
  }

  private async gossipToPeer(peerId: string): Promise<void> {
    if (!this.active) return;
    const queued = await this.store.listQueued(this.nowMs());
    const alreadySent = this.sentToPeer.get(peerId);
    for (const item of queued) {
      if (alreadySent?.has(item.envelopeId)) continue;
      try {
        await this.sendDirectToPeer(peerId, item.envelopeBlob);
        this.markSentToPeer(peerId, item.envelopeId);
      } catch {
        break;
      }
    }
  }

  private checkRateLimit(peerId: string, nowMs: number): boolean {
    let timestamps = this.peerRateWindows.get(peerId);
    if (!timestamps) {
      timestamps = [];
      this.peerRateWindows.set(peerId, timestamps);
    }
    const cutoff = nowMs - this.rateWindowMs;
    while (timestamps.length > 0 && timestamps[0]! < cutoff) {
      timestamps.shift();
    }
    if (timestamps.length >= this.maxPacketsPerPeerPerWindow) {
      return false;
    }
    timestamps.push(nowMs);
    return true;
  }

  private async getAllRoutes(): Promise<MeshRouteEntry[]> {
    const combined = new Map<string, MeshRouteEntry>(this.routes);
    if (this.resolveRoutesFn) {
      const dynamic = await this.resolveRoutesFn();
      for (const r of dynamic) combined.set(r.conversationId, r);
    }
    return Array.from(combined.values());
  }

  /** Exposed for deterministic tests as well as transport listener. */
  async handleIncomingPacket(event: MeshPacketEvent): Promise<void> {
    const nowMs = this.nowMs();
    const nowSec = Math.floor(nowMs / 1000);

    if (!this.checkRateLimit(event.peerId, nowMs)) {
      return;
    }

    let envelope: MeshEnvelope;
    try {
      envelope = decodeMeshEnvelope(event.data);
    } catch {
      return;
    }

    if (isMeshEnvelopeExpired(envelope, nowSec)) {
      return;
    }

    if (!verifyMeshPow(envelope, this.powDifficultyBits)) {
      return;
    }

    const envelopeIdHex = bytesToHex(envelope.envelopeId);
    if (await this.store.hasSeen(envelopeIdHex)) {
      return;
    }

    const expiresAtMs = (envelope.createdAt + envelope.ttlSeconds) * 1000;
    await this.store.markSeen(envelopeIdHex, nowMs, expiresAtMs);
    this.markSentToPeer(event.peerId, envelopeIdHex);

    // Check whether this envelope is addressed to one of our contacts or groups
    const allRoutes = await this.getAllRoutes();
    let matchedRoute: MeshRouteEntry | null = null;
    for (const route of allRoutes) {
      if (matchesRoutingTag(envelope.routingTag, route.sharedSecret, nowSec, 1)) {
        matchedRoute = route;
        break;
      }
    }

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

      await this.dispatchAddressedPayload(envelope, inner, matchedRoute, event.peerId);

      // Group text messages can still be relayed to other group members if hop budget remains
      if (envelope.flags !== MeshEnvelopeFlags.GROUP_TEXT) {
        return;
      }
    }

    // Store-and-forward relay for packets not addressed to us (or group fan-out)
    if (!this.settings.relayEnabled) return;
    if (!canRelayMeshEnvelope(envelope, nowSec)) return;

    const relayed = incrementEnvelopeHop(envelope);
    const relayedBytes = encodeMeshEnvelope(relayed);
    const isMedia = (envelope.flags & MEDIA_FLAGS_MASK) !== 0;

    const enq = await this.store.enqueue(
      {
        envelopeId: envelopeIdHex,
        isOwn: false,
        isMedia,
        byteSize: relayedBytes.byteLength,
        hopCount: relayed.hopCount,
        maxHops: relayed.maxHops,
        expiresAt: expiresAtMs,
        createdAt: nowMs,
        envelopeBlob: relayedBytes,
        status: "queued",
      },
      {
        relayTextMaxBytes: this.settings.relayTextMaxBytes,
        relayMediaMaxBytes: this.settings.relayMediaMaxBytes,
      },
    );

    if (!enq.accepted) return;

    for (const peer of this.peers.values()) {
      if (peer.peerId === event.peerId) continue;
      try {
        await this.sendDirectToPeer(peer.peerId, relayedBytes);
        this.markSentToPeer(peer.peerId, envelopeIdHex);
      } catch {
        // Ignore transient peer send failures; envelope stays queued.
      }
    }
  }

  private async dispatchAddressedPayload(
    envelope: MeshEnvelope,
    inner: Uint8Array,
    route: MeshRouteEntry,
    fromPeerId: string,
  ): Promise<void> {
    if (
      envelope.flags === MeshEnvelopeFlags.DIRECT_TEXT ||
      envelope.flags === MeshEnvelopeFlags.GROUP_TEXT
    ) {
      const parsed = JSON.parse(TEXT_DECODER.decode(inner)) as MeshInnerTextPayload;
      if (!parsed.clientMessageId || !parsed.conversationId) return;

      // Deduplicate against server delivery so no duplicate row appears when server returns!
      if (this.messageStore) {
        const existing = await this.messageStore.getByClientId(parsed.clientMessageId);
        if (existing) return;
      }
      // P2-03: never resurrect a disappearing message that was already purged & tombstoned.
      if (this.isTombstoned && (await this.isTombstoned(parsed.clientMessageId))) {
        return;
      }

      const bodyBytes = base64ToBytes(parsed.bodyBase64);
      const plaintext = route.decryptInner
        ? await route.decryptInner(bodyBytes, parsed)
        : TEXT_DECODER.decode(bodyBytes);

      const localMsg: LocalMessage = {
        id: `mesh-${parsed.clientMessageId}`,
        clientId: parsed.clientMessageId,
        conversationId: parsed.conversationId,
        direction: "incoming",
        kind: "text",
        plaintext,
        status: "delivered",
        senderDeviceId: parsed.senderDeviceId,
        senderUserId: parsed.senderUserId,
        createdAt: parsed.createdAt,
        deliveryTransport: "mesh",
      };

      if (this.messageStore) {
        await this.messageStore.insert(localMsg);
      }
      this.onIncomingMessage?.(localMsg);
      return;
    }

    if (envelope.flags === MeshEnvelopeFlags.DELIVERY_RECEIPT) {
      const parsed = JSON.parse(TEXT_DECODER.decode(inner)) as MeshInnerReceiptPayload;
      if (parsed.clientMessageId && this.messageStore) {
        const existing = await this.messageStore.getByClientId(parsed.clientMessageId);
        if (existing) {
          await this.messageStore.updateStatus(existing.id, "delivered");
        }
      }
      return;
    }

    if (envelope.flags === MeshEnvelopeFlags.MEDIA_MANIFEST) {
      const manifest = decodeMediaManifest(inner);
      // P2-03: never resurrect a disappeared media message over mesh.
      if (manifest.transferId && this.isTombstoned && (await this.isTombstoned(manifest.transferId))) {
        return;
      }
      const destUri = `${this.incomingMediaDir}/${manifest.transferId}-${manifest.fileName}`;
      const accepted = await this.mediaManager.beginIncomingTransfer(
        manifest,
        destUri,
        { isOwn: true },
      );
      if (!accepted.accepted) return;

      this.mediaRouteByTransfer.set(manifest.transferId, {
        sharedSecret: route.sharedSecret,
        peerId: fromPeerId,
      });

      await this.store.upsertMediaTransfer({
        transferId: manifest.transferId,
        direction: "incoming",
        peerId: fromPeerId,
        filePath: destUri,
        fileSha256: manifest.fileSha256Hex,
        totalBytes: manifest.totalBytes,
        chunkSize: manifest.chunkSize,
        totalChunks: manifest.totalChunks,
        ackedBitmap: "",
        activeTransport: "lan",
        state: "transferring",
        updatedAt: this.nowMs(),
      });
      return;
    }

    if (envelope.flags === MeshEnvelopeFlags.MEDIA_CHUNK) {
      const chunk = decodeMediaChunk(inner);
      // Ignore chunks for transfers that were never accepted (e.g. tombstoned or relay cap).
      if (!this.mediaManager.getIncomingTransfer(chunk.transferId)) {
        return;
      }
      const ack: MeshMediaAck = await this.mediaManager.receiveChunk(chunk);

      const incoming = this.mediaManager.getIncomingTransfer(chunk.transferId);
      if (incoming) {
        await this.store.upsertMediaTransfer({
          transferId: incoming.transferId,
          direction: "incoming",
          peerId: fromPeerId,
          filePath: incoming.destUri,
          fileSha256: incoming.manifest.fileSha256Hex,
          totalBytes: incoming.manifest.totalBytes,
          chunkSize: incoming.manifest.chunkSize,
          totalChunks: incoming.manifest.totalChunks,
          ackedBitmap: serializeAckedBitmap(incoming.receivedChunks),
          activeTransport: "lan",
          state: ack.complete ? (ack.verified ? "completed" : "failed") : "transferring",
          updatedAt: this.nowMs(),
        });
      }

      // Send ACK back to sender
      const ackEnv = createMeshEnvelope({
        flags: MeshEnvelopeFlags.MEDIA_ACK,
        sharedSecret: route.sharedSecret,
        innerPayload: encodeMediaAck(ack),
        createdAt: Math.floor(this.nowMs() / 1000),
        difficultyBits: this.powDifficultyBits,
      });
      await this.sendDirectToPeer(fromPeerId, encodeMeshEnvelope(ackEnv)).catch(() => undefined);

      if (ack.complete && ack.verified && incoming) {
        this.onIncomingMediaComplete?.({
          transferId: incoming.transferId,
          destUri: incoming.destUri,
          manifest: incoming.manifest,
        });
      }
      return;
    }

    if (envelope.flags === MeshEnvelopeFlags.MEDIA_ACK) {
      const ack = decodeMediaAck(inner);
      this.mediaManager.applyIncomingAck(ack);
      const existing = await this.store.getMediaTransfer(ack.transferId);
      if (existing) {
        const merged = parseAckedBitmap(existing.ackedBitmap);
        for (let i = 0; i <= ack.highestContiguousIndex; i++) merged.add(i);
        for (const i of ack.receivedIndices) merged.add(i);
        await this.store.upsertMediaTransfer({
          ...existing,
          ackedBitmap: serializeAckedBitmap(merged),
          state: ack.complete ? (ack.verified ? "completed" : "failed") : "transferring",
          updatedAt: this.nowMs(),
        });
      }
    }
  }

  private upgradeActiveTransfersForPeer(peerId: string, nextTransport: MeshTransportKind): void {
    for (const [transferId, meta] of this.mediaRouteByTransfer.entries()) {
      if (meta.peerId !== peerId) continue;
      const out = this.mediaManager.getOutgoingTransfer(transferId);
      if (out && !out.completed) {
        this.mediaManager.upgradeTransferTransport(transferId, nextTransport);
        void this.store
          .getMediaTransfer(transferId)
          .then((rec) => {
            if (!rec) return;
            return this.store.upsertMediaTransfer({
              ...rec,
              activeTransport: nextTransport,
              updatedAt: this.nowMs(),
            });
          })
          .catch(() => undefined);
      }
    }
  }

  private emitSnapshot(): void {
    const snap = this.getSnapshot();
    for (const listener of this.listeners) {
      try {
        listener(snap);
      } catch {
        // Isolate subscriber errors
      }
    }
  }
}

