export type MeshTransportKind = "lan" | "wifi_direct" | "multipeer" | "classic_bt" | "ble";

/**
 * Automatic fastest-link selection order:
 * Local Wi-Fi / Hotspot LAN -> Wi-Fi Direct / Apple MultipeerConnectivity (P2P Wi-Fi)
 * -> Classic Bluetooth RFCOMM -> BLE GATT.
 */
export const MESH_TRANSPORT_PRIORITY: readonly MeshTransportKind[] = [
  "lan",
  "wifi_direct",
  "multipeer",
  "classic_bt",
  "ble",
] as const;

export interface MeshPeer {
  peerId: string;
  transports: MeshTransportKind[];
  /** Opaque short fingerprint or display hint (never a plaintext username). */
  displayHint?: string;
  /** True when the remote device is already bonded/paired for Classic Bluetooth RFCOMM. */
  pairedClassicBt?: boolean;
  /** Optional Bluetooth MAC/identifier used by requestClassicPair. */
  classicBtAddress?: string;
  /** Last observed RSSI in dBm (for BLE / Classic BT). */
  rssi?: number;
  /** Discovered local IPv4 address on LAN / Hotspot. */
  lanAddress?: string;
  /** Discovered TCP port on LAN / Hotspot. */
  lanPort?: number;
  /** True when this peer is acting as the local mobile hotspot host. */
  isHotspotHost?: boolean;
  /** Last seen timestamp in milliseconds since Unix epoch. */
  lastSeenAt: number;
}

export const MeshEnvelopeFlags = {
  DIRECT_TEXT: 0x01,
  GROUP_TEXT: 0x02,
  DELIVERY_RECEIPT: 0x04,
  MEDIA_MANIFEST: 0x08,
  MEDIA_CHUNK: 0x10,
  MEDIA_ACK: 0x20,
  GOSSIP_INV: 0x40,
} as const;

export type MeshEnvelopeFlag = (typeof MeshEnvelopeFlags)[keyof typeof MeshEnvelopeFlags];

export interface MeshEnvelope {
  version: number;
  flags: number;
  hopCount: number;
  maxHops: number;
  ttlSeconds: number;
  /** Unix timestamp in seconds. */
  createdAt: number;
  /** 16-byte random envelope identifier used for deduplication. */
  envelopeId: Uint8Array;
  /** 8-byte hourly rotating HMAC-SHA256 recipient/group routing tag. */
  routingTag: Uint8Array;
  /** 8-byte hashcash proof-of-work nonce. */
  powNonce: Uint8Array;
  /** Outer-encrypted binary payload (or raw payload before sealing). */
  payload: Uint8Array;
}

export interface MeshMediaManifest {
  transferId: string;
  fileName: string;
  mimeType: string;
  /** Total encrypted .genc file size in bytes (unlimited for direct transfers). */
  totalBytes: number;
  /** Chunk size in bytes (default 65536 = 64 KiB). */
  chunkSize: number;
  totalChunks: number;
  /** Whole-file SHA-256 hex digest of the encrypted .genc stream. */
  fileSha256Hex: string;
  /** True when this transfer is being multi-hop relayed for another user. */
  isRelayed?: boolean;
}

export interface MeshMediaChunk {
  transferId: string;
  chunkIndex: number;
  totalChunks: number;
  /** SHA-256 hex digest of this chunk's bytes. */
  chunkSha256Hex: string;
  data: Uint8Array;
}

export interface MeshMediaAck {
  transferId: string;
  /** Highest contiguous chunk index received starting from 0 (-1 if none yet). */
  highestContiguousIndex: number;
  /** Optional sparse list of additional received chunk indices above highestContiguousIndex. */
  receivedIndices: number[];
  complete: boolean;
  verified?: boolean;
  error?: string;
}

export type MeshMode = "auto_fallback" | "always_on";

export interface MeshSettings {
  /** Mesh is OFF by default behind an explicit radio-visibility opt-in. */
  enabled: boolean;
  /** auto_fallback activates radios only when the server is unreachable. */
  mode: MeshMode;
  enableLanHotspot: boolean;
  enableWifiDirect: boolean;
  enableMultipeer: boolean;
  enableClassicBt: boolean;
  enableBle: boolean;
  /** Allow relaying other users' encrypted envelopes (never decryptable by this phone). */
  relayEnabled: boolean;
  /** Max bytes stored for other users' relayed text/control envelopes. */
  relayTextMaxBytes: number;
  /**
   * Max bytes stored for other users' relayed media chunks/files (0 = unlimited).
   * Direct outgoing/incoming media has no size limit and is never evicted by this cap.
   */
  relayMediaMaxBytes: number;
}

export const DEFAULT_MESH_SETTINGS: MeshSettings = {
  enabled: false,
  mode: "auto_fallback",
  enableLanHotspot: true,
  enableWifiDirect: true,
  enableMultipeer: true,
  enableClassicBt: true,
  enableBle: true,
  relayEnabled: true,
  relayTextMaxBytes: 2 * 1024 * 1024,
  relayMediaMaxBytes: 50 * 1024 * 1024,
};

export interface MeshCapabilities {
  platform: "android" | "ios" | "simulated" | "unsupported";
  supportedTransports: MeshTransportKind[];
  unsupportedTransports: Partial<Record<MeshTransportKind, string>>;
  supportsClassicPairing: boolean;
  lan?: boolean;
  wifiDirect?: boolean;
  multipeer?: boolean;
  classicBt?: boolean;
  ble?: boolean;
}

export interface MeshTransportStatus {
  running: boolean;
  activeTransports: MeshTransportKind[];
  peerCount: number;
  isHotspotHost?: boolean;
}

export interface MeshPacketEvent {
  peerId: string;
  transport: MeshTransportKind;
  data: Uint8Array;
  receivedAt: number;
}

export interface MeshPairStateEvent {
  peerId: string;
  state: "bonding" | "bonded" | "failed" | "none";
  reason?: string;
}

export interface MeshTransport {
  getCapabilities(): Promise<MeshCapabilities>;
  start(settings: MeshSettings): Promise<void>;
  stop(): Promise<void>;
  getStatus(): Promise<MeshTransportStatus>;
  getPeers(): Promise<MeshPeer[]>;
  sendPacket(peerId: string, transport: MeshTransportKind, data: Uint8Array): Promise<void>;
  sendBestEffort(peerId: string, data: Uint8Array): Promise<MeshTransportKind>;
  requestClassicPair(peerId: string): Promise<boolean>;
  makeDiscoverable?(seconds: number): Promise<boolean>;
  onPeerFound(cb: (peer: MeshPeer) => void): () => void;
  onPeerLost(cb: (peerId: string) => void): () => void;
  onPacketReceived(cb: (event: MeshPacketEvent) => void): () => void;
  onPairStateChanged(cb: (event: MeshPairStateEvent) => void): () => void;
  onTransportStatusChanged(cb: (status: MeshTransportStatus) => void): () => void;
}

export type MeshTransportEnabledMap = Partial<Record<MeshTransportKind, boolean>>;

export function settingsToEnabledMap(settings: MeshSettings): MeshTransportEnabledMap {
  return {
    lan: settings.enableLanHotspot,
    wifi_direct: settings.enableWifiDirect,
    multipeer: settings.enableMultipeer,
    classic_bt: settings.enableClassicBt,
    ble: settings.enableBle,
  };
}

export function isTransportEnabled(
  transport: MeshTransportKind,
  enabled?: MeshTransportEnabledMap,
): boolean {
  if (!enabled) return true;
  const val = enabled[transport];
  return val === undefined ? true : val;
}

/**
 * Picks the fastest available transport for a peer according to
 * lan > wifi_direct > classic_bt > ble.
 */
export function selectFastestTransport(
  peer: Pick<MeshPeer, "transports">,
  enabled?: MeshTransportEnabledMap,
): MeshTransportKind | null {
  for (const kind of MESH_TRANSPORT_PRIORITY) {
    if (peer.transports.includes(kind) && isTransportEnabled(kind, enabled)) {
      return kind;
    }
  }
  return null;
}

/**
 * Returns true when sending media over an unpaired BLE-only link where pairing
 * for Classic Bluetooth RFCOMM would significantly speed up transfer.
 */
export function shouldPromptBleSpeedup(
  peer: Pick<MeshPeer, "transports" | "pairedClassicBt">,
  isMedia: boolean,
  enabled?: MeshTransportEnabledMap,
): boolean {
  if (!isMedia) return false;
  if (!isTransportEnabled("classic_bt", enabled)) return false;
  if (peer.pairedClassicBt) return false;
  const fastest = selectFastestTransport(peer, enabled);
  return fastest === "ble";
}
