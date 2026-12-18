import type {
  GdotMeshNativeModule,
  NativeMeshEventSubscription,
  NativeMeshPeer,
} from "../../modules/gdot-mesh/src";
import {
  DEFAULT_MESH_SETTINGS,
  selectFastestTransport,
  settingsToEnabledMap,
  type MeshCapabilities,
  type MeshPacketEvent,
  type MeshPairStateEvent,
  type MeshPeer,
  type MeshSettings,
  type MeshTransport,
  type MeshTransportKind,
  type MeshTransportStatus,
} from "./mesh-types";

const VALID_TRANSPORTS = new Set<MeshTransportKind>([
  "lan",
  "wifi_direct",
  "multipeer",
  "classic_bt",
  "ble",
]);

function filterTransports(raw: string[] | undefined): MeshTransportKind[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter((t): t is MeshTransportKind => VALID_TRANSPORTS.has(t as MeshTransportKind));
}

function uint8ToBase64(bytes: Uint8Array): string {
  if (typeof Buffer !== "undefined") {
    return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64");
  }
  let bin = "";
  for (let i = 0; i < bytes.length; i++) {
    bin += String.fromCharCode(bytes[i]!);
  }
  return btoa(bin);
}

function base64ToUint8(b64: string): Uint8Array {
  if (typeof Buffer !== "undefined") {
    const buf = Buffer.from(b64, "base64");
    return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  }
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    out[i] = bin.charCodeAt(i);
  }
  return out;
}

function toMeshPeer(raw: NativeMeshPeer): MeshPeer {
  return {
    peerId: raw.peerId,
    transports: filterTransports(raw.transports),
    displayHint: raw.displayHint,
    pairedClassicBt: raw.pairedClassicBt,
    classicBtAddress: raw.classicBtAddress,
    rssi: raw.rssi,
    lanAddress: raw.lanAddress,
    lanPort: raw.lanPort,
    isHotspotHost: raw.isHotspotHost,
    lastSeenAt: raw.lastSeenAt ?? Date.now(),
  };
}

/**
 * Wraps the native @gdot/mesh Expo module (Android: LAN/Hotspot, Wi-Fi Direct,
 * Classic Bluetooth RFCOMM, BLE GATT; iOS: LAN/Bonjour TCP).
 */
export class NativeMeshTransport implements MeshTransport {
  private readonly native: GdotMeshNativeModule;
  private settings: MeshSettings = { ...DEFAULT_MESH_SETTINGS };

  constructor(nativeModule: GdotMeshNativeModule) {
    this.native = nativeModule;
  }

  async getCapabilities(): Promise<MeshCapabilities> {
    const cap = await this.native.getCapabilities();
    const unsupported: Partial<Record<MeshTransportKind, string>> = {};
    if (cap.unsupportedTransports) {
      for (const [k, v] of Object.entries(cap.unsupportedTransports)) {
        if (VALID_TRANSPORTS.has(k as MeshTransportKind)) {
          unsupported[k as MeshTransportKind] = v;
        }
      }
    }
    const supported = filterTransports(cap.supportedTransports);
    return {
      platform: cap.platform,
      supportedTransports: supported,
      unsupportedTransports: unsupported,
      supportsClassicPairing: Boolean(cap.supportsClassicPairing),
      lan: cap.lan ?? supported.includes("lan"),
      wifiDirect: cap.wifiDirect ?? supported.includes("wifi_direct"),
      multipeer: cap.multipeer ?? supported.includes("multipeer"),
      classicBt: cap.classicBt ?? supported.includes("classic_bt"),
      ble: cap.ble ?? supported.includes("ble"),
    };
  }

  async start(settings: MeshSettings): Promise<void> {
    this.settings = { ...settings };
    await this.native.start({
      enableLanHotspot: settings.enableLanHotspot,
      enableWifiDirect: settings.enableWifiDirect,
      enableMultipeer: settings.enableMultipeer,
      enableClassicBt: settings.enableClassicBt,
      enableBle: settings.enableBle,
    });
  }

  async stop(): Promise<void> {
    await this.native.stop();
  }

  async getStatus(): Promise<MeshTransportStatus> {
    const st = await this.native.getStatus();
    return {
      running: Boolean(st.running),
      activeTransports: filterTransports(st.activeTransports),
      peerCount: Number(st.peerCount ?? 0),
      isHotspotHost: st.isHotspotHost,
    };
  }

  async getPeers(): Promise<MeshPeer[]> {
    const list = await this.native.getPeers();
    return Array.isArray(list) ? list.map(toMeshPeer) : [];
  }

  async sendPacket(
    peerId: string,
    transport: MeshTransportKind,
    data: Uint8Array,
  ): Promise<void> {
    const ok = await this.native.sendPacket(peerId, transport, uint8ToBase64(data));
    if (!ok) {
      throw new Error("Native mesh sendPacket failed for peer " + peerId + " over " + transport);
    }
  }

  async sendBestEffort(peerId: string, data: Uint8Array): Promise<MeshTransportKind> {
    const peers = await this.getPeers();
    const peer = peers.find((p) => p.peerId === peerId);
    if (!peer) {
      throw new Error("Peer not reachable: " + peerId);
    }
    const fastest = selectFastestTransport(peer, settingsToEnabledMap(this.settings));
    if (!fastest) {
      throw new Error("No enabled transport available for peer: " + peerId);
    }
    await this.sendPacket(peerId, fastest, data);
    return fastest;
  }

  async requestClassicPair(peerId: string): Promise<boolean> {
    return this.native.requestClassicPair(peerId);
  }

  async makeDiscoverable(seconds: number): Promise<boolean> {
    return this.native.makeDiscoverable(seconds);
  }

  private subscribe(
    eventName: string,
    handler: (payload: Record<string, unknown>) => void,
  ): () => void {
    const sub: NativeMeshEventSubscription | undefined = this.native.addListener?.(
      eventName,
      handler,
    );
    return () => sub?.remove();
  }

  onPeerFound(cb: (peer: MeshPeer) => void): () => void {
    return this.subscribe("onPeerFound", (payload) => {
      cb(toMeshPeer(payload as unknown as NativeMeshPeer));
    });
  }

  onPeerLost(cb: (peerId: string) => void): () => void {
    return this.subscribe("onPeerLost", (payload) => {
      if (typeof payload.peerId === "string") {
        cb(payload.peerId);
      }
    });
  }

  onPacketReceived(cb: (event: MeshPacketEvent) => void): () => void {
    return this.subscribe("onPacketReceived", (payload) => {
      const transport = payload.transport as MeshTransportKind;
      if (
        typeof payload.peerId === "string" &&
        VALID_TRANSPORTS.has(transport) &&
        typeof payload.base64Data === "string"
      ) {
        cb({
          peerId: payload.peerId,
          transport,
          data: base64ToUint8(payload.base64Data),
          receivedAt: Number(payload.receivedAt ?? Date.now()),
        });
      }
    });
  }

  onPairStateChanged(cb: (event: MeshPairStateEvent) => void): () => void {
    return this.subscribe("onPairStateChanged", (payload) => {
      if (typeof payload.peerId === "string" && typeof payload.state === "string") {
        cb({
          peerId: payload.peerId,
          state: payload.state as MeshPairStateEvent["state"],
          reason: typeof payload.reason === "string" ? payload.reason : undefined,
        });
      }
    });
  }

  onTransportStatusChanged(cb: (status: MeshTransportStatus) => void): () => void {
    return this.subscribe("onTransportStatusChanged", (payload) => {
      cb({
        running: Boolean(payload.running),
        activeTransports: filterTransports(payload.activeTransports as string[]),
        peerCount: Number(payload.peerCount ?? 0),
        isHotspotHost:
          typeof payload.isHotspotHost === "boolean" ? payload.isHotspotHost : undefined,
      });
    });
  }
}

/**
 * Safe no-op fallback for web, Node, or environments without @gdot/mesh.
 */
export class UnsupportedMeshTransport implements MeshTransport {
  async getCapabilities(): Promise<MeshCapabilities> {
    return {
      platform: "unsupported",
      supportedTransports: [],
      unsupportedTransports: {
        lan: "Native mesh module unavailable in this environment",
        wifi_direct: "Native mesh module unavailable in this environment",
        multipeer: "Native mesh module unavailable in this environment",
        classic_bt: "Native mesh module unavailable in this environment",
        ble: "Native mesh module unavailable in this environment",
      },
      supportsClassicPairing: false,
      lan: false,
      wifiDirect: false,
      multipeer: false,
      classicBt: false,
      ble: false,
    };
  }

  async start(_settings: MeshSettings): Promise<void> {}
  async stop(): Promise<void> {}

  async getStatus(): Promise<MeshTransportStatus> {
    return { running: false, activeTransports: [], peerCount: 0 };
  }

  async getPeers(): Promise<MeshPeer[]> {
    return [];
  }

  async sendPacket(): Promise<void> {
    throw new Error("Mesh transport is not supported in this environment");
  }

  async sendBestEffort(): Promise<MeshTransportKind> {
    throw new Error("Mesh transport is not supported in this environment");
  }

  async requestClassicPair(): Promise<boolean> {
    return false;
  }

  onPeerFound(): () => void {
    return () => {};
  }
  onPeerLost(): () => void {
    return () => {};
  }
  onPacketReceived(): () => void {
    return () => {};
  }
  onPairStateChanged(): () => void {
    return () => {};
  }
  onTransportStatusChanged(): () => void {
    return () => {};
  }
}
