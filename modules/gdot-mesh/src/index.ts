import { Platform, requireNativeModule } from "expo-modules-core";

export interface NativeMeshCapabilities {
  platform: "android" | "ios" | "unsupported";
  supportedTransports: string[];
  unsupportedTransports: Record<string, string>;
  supportsClassicPairing: boolean;
  lan?: boolean;
  wifiDirect?: boolean;
  multipeer?: boolean;
  classicBt?: boolean;
  ble?: boolean;
}

export interface NativeMeshStartConfig {
  enableLanHotspot: boolean;
  enableWifiDirect: boolean;
  enableMultipeer?: boolean;
  enableClassicBt: boolean;
  enableBle: boolean;
  localPeerId?: string;
}

export interface NativeTrustedDeviceEntry {
  userId: string;
  deviceId: string;
  dskPublicBase64Url: string;
}

export interface NativeMeshStatus {
  running: boolean;
  activeTransports: string[];
  peerCount: number;
  unverifiedPeerCount?: number;
  isHotspotHost?: boolean;
  localPeerId?: string;
  beaconPublicKey?: string;
  hasValidBeaconCert?: boolean;
  beaconCertExpiresAt?: number;
}

export interface NativeMeshPeer {
  peerId: string;
  transports: string[];
  displayHint?: string;
  pairedClassicBt?: boolean;
  classicBtAddress?: string;
  rssi?: number;
  lanAddress?: string;
  lanPort?: number;
  isHotspotHost?: boolean;
  certHashHex16?: string;
  verifiedUserId?: string;
  verifiedDeviceId?: string;
  lastSeenAt: number;
}

export interface NativeMeshPacketEvent {
  peerId: string;
  transport: string;
  base64Data: string;
  receivedAt: number;
}

export interface NativeMeshPairEvent {
  peerId: string;
  state: "bonding" | "bonded" | "failed" | "none";
  reason?: string;
}

export interface NativeMeshEventSubscription {
  remove: () => void;
}

export interface GdotMeshNativeModule {
  getCapabilities(): Promise<NativeMeshCapabilities>;
  setBeaconCert(cert: string | null): Promise<boolean>;
  setTrustedDeviceKeys(
    knownUserIds: string[],
    devices: NativeTrustedDeviceEntry[],
  ): Promise<boolean>;
  getUnverifiedPeers(): Promise<NativeMeshPeer[]>;
  verifyPeerHandshake(peerId: string): Promise<boolean>;
  start(config: NativeMeshStartConfig): Promise<boolean>;
  stop(): Promise<boolean>;
  getStatus(): Promise<NativeMeshStatus>;
  getPeers(): Promise<NativeMeshPeer[]>;
  sendPacket(peerId: string, transport: string, base64Data: string): Promise<boolean>;
  requestClassicPair(peerId: string): Promise<boolean>;
  makeDiscoverable(seconds: number): Promise<boolean>;
  addListener?(
    eventName: string,
    listener: (event: Record<string, unknown>) => void,
  ): NativeMeshEventSubscription;
}

let cachedNative: GdotMeshNativeModule | null | undefined;

export function getGdotMeshNativeModule(): GdotMeshNativeModule | null {
  if (cachedNative !== undefined) return cachedNative;
  try {
    if (Platform.OS === "android" || Platform.OS === "ios") {
      cachedNative = requireNativeModule<GdotMeshNativeModule>("GdotMesh");
      return cachedNative;
    }
  } catch {
    // Native module not linked (e.g. Expo Go, web, or Node test environment).
  }
  cachedNative = null;
  return null;
}

export default getGdotMeshNativeModule;
