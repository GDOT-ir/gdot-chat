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
} from "@/lib/mesh/mesh-types";

export interface SimulatedLinkOptions {
  transports: MeshTransportKind[];
  pairedClassicBt?: boolean;
  rssi?: number;
  latencyMs?: number;
}

interface InternalLink {
  transports: Set<MeshTransportKind>;
  pairedClassicBt: boolean;
  rssi: number;
  latencyMs: number;
}

export interface SimulatedDeliveryRecord {
  fromPeerId: string;
  toPeerId: string;
  transport: MeshTransportKind;
  bytes: number;
  at: number;
}

/**
 * Deterministic in-memory multi-node radio fabric supporting all 4 mesh
 * transports (lan, wifi_direct, classic_bt, ble), hotspot-host-as-peer groups,
 * dynamic link drops/reconnects, and simulated BLE -> Classic BT pairing.
 */
export class SimulatedMeshNetwork {
  private readonly nodes = new Map<string, SimulatedMeshTransport>();
  private readonly links = new Map<string, InternalLink>();
  public readonly deliveryLog: SimulatedDeliveryRecord[] = [];

  private linkKey(a: string, b: string): string {
    return a < b ? a + "::" + b : b + "::" + a;
  }

  registerNode(
    peerId: string,
    options?: {
      isHotspotHost?: boolean;
      lanAddress?: string;
      capabilities?: Partial<MeshCapabilities>;
    },
  ): SimulatedMeshTransport {
    const existing = this.nodes.get(peerId);
    if (existing) return existing;
    const node = new SimulatedMeshTransport(this, peerId, options);
    this.nodes.set(peerId, node);
    return node;
  }

  getNode(peerId: string): SimulatedMeshTransport | undefined {
    return this.nodes.get(peerId);
  }

  connect(a: string, b: string, options: SimulatedLinkOptions): void {
    const key = this.linkKey(a, b);
    const link: InternalLink = {
      transports: new Set(options.transports),
      pairedClassicBt: options.pairedClassicBt ?? options.transports.includes("classic_bt"),
      rssi: options.rssi ?? -55,
      latencyMs: options.latencyMs ?? 0,
    };
    this.links.set(key, link);
    this.notifyPeersChanged(a, b);
  }

  /**
   * Connects a mobile hotspot host phone and all client phones connected to its
   * hotspot into a full Local Wi-Fi / Hotspot LAN clique (including the hotspot
   * host itself as a full peer).
   */
  connectHotspotGroup(hostPeerId: string, clientPeerIds: string[]): void {
    const hostNode = this.nodes.get(hostPeerId);
    if (hostNode) {
      hostNode.setHotspotHost(true);
    }
    const all = [hostPeerId, ...clientPeerIds];
    for (let i = 0; i < all.length; i++) {
      for (let j = i + 1; j < all.length; j++) {
        const a = all[i]!;
        const b = all[j]!;
        const existing = this.links.get(this.linkKey(a, b));
        if (existing) {
          existing.transports.add("lan");
          this.notifyPeersChanged(a, b);
        } else {
          this.connect(a, b, { transports: ["lan"] });
        }
      }
    }
  }

  disconnect(a: string, b: string): void {
    const key = this.linkKey(a, b);
    if (!this.links.delete(key)) return;
    this.nodes.get(a)?._emitPeerLost(b);
    this.nodes.get(b)?._emitPeerLost(a);
  }

  getLink(a: string, b: string): InternalLink | undefined {
    return this.links.get(this.linkKey(a, b));
  }

  getVisiblePeersFor(peerId: string, settings: MeshSettings): MeshPeer[] {
    const enabledMap = settingsToEnabledMap(settings);
    const out: MeshPeer[] = [];
    for (const [otherId, otherNode] of this.nodes.entries()) {
      if (otherId === peerId || !otherNode.isRunning()) continue;
      const link = this.getLink(peerId, otherId);
      if (!link) continue;
      const otherEnabled = settingsToEnabledMap(otherNode.getSettings());
      const transports: MeshTransportKind[] = [];
      for (const t of link.transports) {
        if (enabledMap[t] !== false && otherEnabled[t] !== false) {
          transports.push(t);
        }
      }
      if (transports.length === 0) continue;
      out.push({
        peerId: otherId,
        transports,
        pairedClassicBt: link.pairedClassicBt,
        classicBtAddress: "SIM:" + otherId,
        rssi: link.rssi,
        lanAddress: transports.includes("lan") ? otherNode.lanAddress : undefined,
        lanPort: transports.includes("lan") ? 45454 : undefined,
        isHotspotHost: otherNode.isHotspotHost,
        lastSeenAt: Date.now(),
      });
    }
    return out;
  }

  async deliverPacket(
    fromPeerId: string,
    toPeerId: string,
    transport: MeshTransportKind,
    data: Uint8Array,
  ): Promise<void> {
    const fromNode = this.nodes.get(fromPeerId);
    const toNode = this.nodes.get(toPeerId);
    if (!fromNode?.isRunning() || !toNode?.isRunning()) {
      throw new Error("Cannot deliver packet: peer not running");
    }
    const link = this.getLink(fromPeerId, toPeerId);
    if (!link || !link.transports.has(transport)) {
      throw new Error("No active " + transport + " link between " + fromPeerId + " and " + toPeerId);
    }
    if (link.latencyMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, link.latencyMs));
    }
    const copy = new Uint8Array(data);
    this.deliveryLog.push({
      fromPeerId,
      toPeerId,
      transport,
      bytes: copy.length,
      at: Date.now(),
    });
    toNode._emitPacket({
      peerId: fromPeerId,
      transport,
      data: copy,
      receivedAt: Date.now(),
    });
  }

  async pairClassicBt(fromPeerId: string, toPeerId: string): Promise<boolean> {
    const link = this.getLink(fromPeerId, toPeerId);
    if (!link) return false;
    const fromNode = this.nodes.get(fromPeerId);
    const toNode = this.nodes.get(toPeerId);
    fromNode?._emitPairState({ peerId: toPeerId, state: "bonding" });
    link.pairedClassicBt = true;
    link.transports.add("classic_bt");
    fromNode?._emitPairState({ peerId: toPeerId, state: "bonded" });
    toNode?._emitPairState({ peerId: fromPeerId, state: "bonded" });
    this.notifyPeersChanged(fromPeerId, toPeerId);
    return true;
  }

  notifyNodeStarted(peerId: string): void {
    for (const otherId of this.nodes.keys()) {
      if (otherId === peerId) continue;
      if (this.getLink(peerId, otherId)) {
        this.notifyPeersChanged(peerId, otherId);
      }
    }
  }

  notifyNodeStopped(peerId: string): void {
    for (const [otherId, otherNode] of this.nodes.entries()) {
      if (otherId === peerId || !otherNode.isRunning()) continue;
      if (this.getLink(peerId, otherId)) {
        otherNode._emitPeerLost(peerId);
      }
    }
  }

  private notifyPeersChanged(a: string, b: string): void {
    const nodeA = this.nodes.get(a);
    const nodeB = this.nodes.get(b);
    if (!nodeA?.isRunning() || !nodeB?.isRunning()) return;
    const peerBForA = this.getVisiblePeersFor(a, nodeA.getSettings()).find((p) => p.peerId === b);
    const peerAForB = this.getVisiblePeersFor(b, nodeB.getSettings()).find((p) => p.peerId === a);
    if (peerBForA) nodeA._emitPeerFound(peerBForA);
    if (peerAForB) nodeB._emitPeerFound(peerAForB);
  }
}

export class SimulatedMeshTransport implements MeshTransport {
  public readonly peerId: string;
  public readonly lanAddress: string;
  public isHotspotHost: boolean;

  private readonly network: SimulatedMeshNetwork;
  private readonly capabilitiesOverride?: Partial<MeshCapabilities>;
  private running = false;
  private settings: MeshSettings = { ...DEFAULT_MESH_SETTINGS };

  private readonly peerFoundListeners = new Set<(peer: MeshPeer) => void>();
  private readonly peerLostListeners = new Set<(peerId: string) => void>();
  private readonly packetListeners = new Set<(event: MeshPacketEvent) => void>();
  private readonly pairListeners = new Set<(event: MeshPairStateEvent) => void>();
  private readonly statusListeners = new Set<(status: MeshTransportStatus) => void>();

  constructor(
    network: SimulatedMeshNetwork,
    peerId: string,
    options?: {
      isHotspotHost?: boolean;
      lanAddress?: string;
      capabilities?: Partial<MeshCapabilities>;
    },
  ) {
    this.network = network;
    this.peerId = peerId;
    this.isHotspotHost = options?.isHotspotHost ?? false;
    this.lanAddress = options?.lanAddress ?? "192.168.43." + String((peerId.length * 17) % 240 + 2);
    this.capabilitiesOverride = options?.capabilities;
  }

  setHotspotHost(isHost: boolean): void {
    this.isHotspotHost = isHost;
  }

  isRunning(): boolean {
    return this.running;
  }

  getSettings(): MeshSettings {
    return this.settings;
  }

  async getCapabilities(): Promise<MeshCapabilities> {
    const supported = this.capabilitiesOverride?.supportedTransports ?? [
      "lan",
      "wifi_direct",
      "multipeer",
      "classic_bt",
      "ble",
    ];
    return {
      platform: this.capabilitiesOverride?.platform ?? "simulated",
      supportedTransports: supported,
      unsupportedTransports: this.capabilitiesOverride?.unsupportedTransports ?? {},
      supportsClassicPairing:
        this.capabilitiesOverride?.supportsClassicPairing ?? supported.includes("classic_bt"),
      lan: this.capabilitiesOverride?.lan ?? supported.includes("lan"),
      wifiDirect: this.capabilitiesOverride?.wifiDirect ?? supported.includes("wifi_direct"),
      multipeer: this.capabilitiesOverride?.multipeer ?? supported.includes("multipeer"),
      classicBt: this.capabilitiesOverride?.classicBt ?? supported.includes("classic_bt"),
      ble: this.capabilitiesOverride?.ble ?? supported.includes("ble"),
    };
  }

  async start(settings: MeshSettings): Promise<void> {
    this.settings = { ...settings };
    this.running = true;
    this.network.notifyNodeStarted(this.peerId);
    this.emitStatus();
  }

  async stop(): Promise<void> {
    if (!this.running) return;
    this.running = false;
    this.network.notifyNodeStopped(this.peerId);
    this.emitStatus();
  }

  async getStatus(): Promise<MeshTransportStatus> {
    const peers = this.running ? this.network.getVisiblePeersFor(this.peerId, this.settings) : [];
    const active: MeshTransportKind[] = [];
    if (this.running) {
      if (this.settings.enableLanHotspot) active.push("lan");
      if (this.settings.enableWifiDirect) active.push("wifi_direct");
      if (this.settings.enableMultipeer) active.push("multipeer");
      if (this.settings.enableClassicBt) active.push("classic_bt");
      if (this.settings.enableBle) active.push("ble");
    }
    return {
      running: this.running,
      activeTransports: active,
      peerCount: peers.length,
      isHotspotHost: this.isHotspotHost,
    };
  }

  async getPeers(): Promise<MeshPeer[]> {
    if (!this.running) return [];
    return this.network.getVisiblePeersFor(this.peerId, this.settings);
  }

  async sendPacket(
    peerId: string,
    transport: MeshTransportKind,
    data: Uint8Array,
  ): Promise<void> {
    await this.network.deliverPacket(this.peerId, peerId, transport, data);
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
    return this.network.pairClassicBt(this.peerId, peerId);
  }

  async makeDiscoverable(_seconds: number): Promise<boolean> {
    return this.running && this.settings.enableClassicBt;
  }

  onPeerFound(cb: (peer: MeshPeer) => void): () => void {
    this.peerFoundListeners.add(cb);
    return () => this.peerFoundListeners.delete(cb);
  }

  onPeerLost(cb: (peerId: string) => void): () => void {
    this.peerLostListeners.add(cb);
    return () => this.peerLostListeners.delete(cb);
  }

  onPacketReceived(cb: (event: MeshPacketEvent) => void): () => void {
    this.packetListeners.add(cb);
    return () => this.packetListeners.delete(cb);
  }

  onPairStateChanged(cb: (event: MeshPairStateEvent) => void): () => void {
    this.pairListeners.add(cb);
    return () => this.pairListeners.delete(cb);
  }

  onTransportStatusChanged(cb: (status: MeshTransportStatus) => void): () => void {
    this.statusListeners.add(cb);
    return () => this.statusListeners.delete(cb);
  }

  /** @internal */
  _emitPeerFound(peer: MeshPeer): void {
    for (const cb of this.peerFoundListeners) cb(peer);
  }

  /** @internal */
  _emitPeerLost(peerId: string): void {
    for (const cb of this.peerLostListeners) cb(peerId);
  }

  /** @internal */
  _emitPacket(event: MeshPacketEvent): void {
    for (const cb of this.packetListeners) cb(event);
  }

  /** @internal */
  _emitPairState(event: MeshPairStateEvent): void {
    for (const cb of this.pairListeners) cb(event);
  }

  private emitStatus(): void {
    void this.getStatus().then((status) => {
      for (const cb of this.statusListeners) cb(status);
    });
  }
}
