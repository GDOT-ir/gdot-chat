import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  MemoryMeshRelayStore,
  type IMeshRelayStore,
  type MeshMediaTransferRecord,
  type MeshRelayEnqueueCaps,
  type MeshRelayEnqueueResult,
  type MeshRelayQueueItem,
  type MeshRelayQueueStatus,
  type MeshRelayStats,
} from "@/lib/db/mesh-relay-store";
import type { IMessageStore } from "@/lib/db/message-store";
import type { LocalMessage, MessageStatus } from "@/lib/db/types";
import {
  createMeshEnvelope,
  decodeMeshEnvelope,
  encodeMeshEnvelope,
} from "@/lib/mesh/mesh-envelope";
import {
  encodeMediaAck,
  encodeMediaChunk,
  encodeMediaManifest,
  InMemoryMeshFileIO,
} from "@/lib/mesh/mesh-media-transfer";
import { MeshRelayService, type MeshServiceSnapshot } from "@/lib/mesh/mesh-relay-service";
import {
  MeshEnvelopeFlags,
  type MeshCapabilities,
  type MeshPacketEvent,
  type MeshPairStateEvent,
  type MeshPeer,
  type MeshSettings,
  type MeshTransport,
  type MeshTransportKind,
  type MeshTransportStatus,
} from "@/lib/mesh/mesh-types";

const ENCODER = new TextEncoder();
const START_MS = 1_766_600_000_000;
const POW_BITS = 2;

const DIRECT_SECRET = new Uint8Array(32).fill(0x11);
const GROUP_SECRET = new Uint8Array(32).fill(0x22);
const STRANGER_SECRET = new Uint8Array(32).fill(0x33);

const FLAG_NAMES: Record<number, string> = {
  [MeshEnvelopeFlags.DIRECT_TEXT]: "DIRECT_TEXT",
  [MeshEnvelopeFlags.GROUP_TEXT]: "GROUP_TEXT",
  [MeshEnvelopeFlags.DELIVERY_RECEIPT]: "DELIVERY_RECEIPT",
  [MeshEnvelopeFlags.MEDIA_MANIFEST]: "MEDIA_MANIFEST",
  [MeshEnvelopeFlags.MEDIA_CHUNK]: "MEDIA_CHUNK",
  [MeshEnvelopeFlags.MEDIA_ACK]: "MEDIA_ACK",
  [MeshEnvelopeFlags.GOSSIP_INV]: "GOSSIP_INV",
};

class SequenceRecorder {
  readonly events: string[] = [];
  private readonly envLabels = new Map<string, string>();
  private nextEnv = 1;

  record(entry: string): void {
    this.events.push(entry);
  }

  labelEnv(hex: string): string {
    const existing = this.envLabels.get(hex);
    if (existing) return existing;
    const label = `env#${this.nextEnv++}`;
    this.envLabels.set(hex, label);
    return label;
  }

  pinEnv(hex: string, label: string): void {
    this.envLabels.set(hex, label);
  }

  summarizeFrame(data: Uint8Array): string {
    const env = decodeMeshEnvelope(data);
    const id = this.labelEnv(bytesToHex(env.envelopeId));
    const flag = FLAG_NAMES[env.flags] ?? `0x${env.flags.toString(16)}`;
    return `${id}(${flag},hop=${env.hopCount}/${env.maxHops},ttl=${env.ttlSeconds},bytes=${data.byteLength})`;
  }
}

class RecordingMeshTransport implements MeshTransport {
  capabilities: MeshCapabilities = {
    platform: "android",
    supportedTransports: ["lan", "wifi_direct", "classic_bt", "ble"],
    unsupportedTransports: { multipeer: "Android only" },
    supportsClassicPairing: true,
    lan: true,
    wifiDirect: true,
    classicBt: true,
    ble: true,
  };
  status: MeshTransportStatus = {
    running: false,
    activeTransports: [],
    peerCount: 0,
  };
  peers: MeshPeer[] = [];
  pairResult = true;
  discoverableResult = true;
  bestEffortTransport: MeshTransportKind = "ble";
  onSendBestEffortHook?: () => void;
  failSendPacketFor = new Set<string>();

  private readonly peerFoundCbs = new Set<(peer: MeshPeer) => void>();
  private readonly peerLostCbs = new Set<(peerId: string) => void>();
  private readonly packetCbs = new Set<(event: MeshPacketEvent) => void>();
  private readonly pairCbs = new Set<(event: MeshPairStateEvent) => void>();
  private readonly statusCbs = new Set<(status: MeshTransportStatus) => void>();

  constructor(private readonly rec: SequenceRecorder) {}

  async getCapabilities(): Promise<MeshCapabilities> {
    this.rec.record("transport.getCapabilities()");
    return { ...this.capabilities, supportedTransports: [...this.capabilities.supportedTransports] };
  }

  async start(settings: MeshSettings): Promise<void> {
    this.rec.record(`transport.start(enabled=${settings.enabled},mode=${settings.mode},relay=${settings.relayEnabled})`);
    this.status = {
      running: true,
      activeTransports: ["lan", "ble"],
      peerCount: this.peers.length,
    };
  }

  async stop(): Promise<void> {
    this.rec.record("transport.stop()");
    this.status = { running: false, activeTransports: [], peerCount: 0 };
  }

  async getStatus(): Promise<MeshTransportStatus> {
    this.rec.record(`transport.getStatus()->running=${this.status.running},peers=${this.status.peerCount}`);
    return { ...this.status, activeTransports: [...this.status.activeTransports] };
  }

  async getPeers(): Promise<MeshPeer[]> {
    this.rec.record(`transport.getPeers()->[${this.peers.map((p) => p.peerId).join(",")}]`);
    return this.peers.map((p) => ({ ...p, transports: [...p.transports] }));
  }

  async sendPacket(peerId: string, transport: MeshTransportKind, data: Uint8Array): Promise<void> {
    const summary = this.rec.summarizeFrame(data);
    if (this.failSendPacketFor.has(peerId)) {
      this.rec.record(`transport.sendPacket(${peerId},${transport},${summary})->THROW`);
      throw new Error("simulated peer out of range");
    }
    this.rec.record(`transport.sendPacket(${peerId},${transport},${summary})`);
  }

  async sendBestEffort(peerId: string, data: Uint8Array): Promise<MeshTransportKind> {
    this.onSendBestEffortHook?.();
    const summary = this.rec.summarizeFrame(data);
    this.rec.record(`transport.sendBestEffort(${peerId},${summary})->${this.bestEffortTransport}`);
    return this.bestEffortTransport;
  }

  async requestClassicPair(peerId: string): Promise<boolean> {
    this.rec.record(`transport.requestClassicPair(${peerId})->${this.pairResult}`);
    return this.pairResult;
  }

  async makeDiscoverable(seconds: number): Promise<boolean> {
    this.rec.record(`transport.makeDiscoverable(${seconds})->${this.discoverableResult}`);
    return this.discoverableResult;
  }

  onPeerFound(cb: (peer: MeshPeer) => void): () => void {
    this.rec.record("transport.onPeerFound(register)");
    this.peerFoundCbs.add(cb);
    return () => {
      this.rec.record("transport.onPeerFound(unsub)");
      this.peerFoundCbs.delete(cb);
    };
  }

  onPeerLost(cb: (peerId: string) => void): () => void {
    this.rec.record("transport.onPeerLost(register)");
    this.peerLostCbs.add(cb);
    return () => {
      this.rec.record("transport.onPeerLost(unsub)");
      this.peerLostCbs.delete(cb);
    };
  }

  onPacketReceived(cb: (event: MeshPacketEvent) => void): () => void {
    this.rec.record("transport.onPacketReceived(register)");
    this.packetCbs.add(cb);
    return () => {
      this.rec.record("transport.onPacketReceived(unsub)");
      this.packetCbs.delete(cb);
    };
  }

  onPairStateChanged(cb: (event: MeshPairStateEvent) => void): () => void {
    this.rec.record("transport.onPairStateChanged(register)");
    this.pairCbs.add(cb);
    return () => {
      this.rec.record("transport.onPairStateChanged(unsub)");
      this.pairCbs.delete(cb);
    };
  }

  onTransportStatusChanged(cb: (status: MeshTransportStatus) => void): () => void {
    this.rec.record("transport.onTransportStatusChanged(register)");
    this.statusCbs.add(cb);
    return () => {
      this.rec.record("transport.onTransportStatusChanged(unsub)");
      this.statusCbs.delete(cb);
    };
  }

  emitPeerFound(peer: MeshPeer): void {
    this.rec.record(`event.peerFound(${peer.peerId},[${peer.transports.join(",")}],paired=${Boolean(peer.pairedClassicBt)})`);
    for (const cb of this.peerFoundCbs) cb({ ...peer, transports: [...peer.transports] });
  }

  emitPeerLost(peerId: string): void {
    this.rec.record(`event.peerLost(${peerId})`);
    for (const cb of this.peerLostCbs) cb(peerId);
  }

  emitPacketReceived(event: MeshPacketEvent): void {
    this.rec.record(`event.packetReceived(${event.peerId},${event.transport},${this.rec.summarizeFrame(event.data)})`);
    for (const cb of this.packetCbs) cb(event);
  }

  emitPairStateChanged(event: MeshPairStateEvent): void {
    this.rec.record(`event.pairStateChanged(${event.peerId},${event.state})`);
    for (const cb of this.pairCbs) cb(event);
  }

  emitTransportStatusChanged(status: MeshTransportStatus): void {
    this.rec.record(`event.transportStatusChanged(running=${status.running},peers=${status.peerCount},[${status.activeTransports.join(",")}])`);
    this.status = { ...status, activeTransports: [...status.activeTransports] };
    for (const cb of this.statusCbs) cb(this.status);
  }
}

class RecordingMeshRelayStore implements IMeshRelayStore {
  private readonly inner = new MemoryMeshRelayStore();
  constructor(private readonly rec: SequenceRecorder) {}

  hasSeen(envelopeId: string): Promise<boolean> {
    return this.inner.hasSeen(envelopeId);
  }

  async markSeen(envelopeId: string, seenAtMs: number, expiresAtMs: number): Promise<void> {
    this.rec.record(`store.markSeen(${this.rec.labelEnv(envelopeId)},ttlMs=${expiresAtMs - seenAtMs})`);
    await this.inner.markSeen(envelopeId, seenAtMs, expiresAtMs);
  }

  async enqueue(item: MeshRelayQueueItem, caps: MeshRelayEnqueueCaps): Promise<MeshRelayEnqueueResult> {
    const res = await this.inner.enqueue(item, caps);
    this.rec.record(`store.enqueue(${this.rec.labelEnv(item.envelopeId)},isOwn=${item.isOwn},isMedia=${item.isMedia},hop=${item.hopCount}/${item.maxHops},accepted=${res.accepted})`);
    return res;
  }

  getQueued(envelopeId: string): Promise<MeshRelayQueueItem | null> {
    return this.inner.getQueued(envelopeId);
  }

  listQueued(nowMs?: number): Promise<MeshRelayQueueItem[]> {
    return this.inner.listQueued(nowMs);
  }

  async updateStatus(envelopeId: string, status: MeshRelayQueueStatus): Promise<void> {
    this.rec.record(`store.updateStatus(${this.rec.labelEnv(envelopeId)},${status})`);
    await this.inner.updateStatus(envelopeId, status);
  }

  async removeQueued(envelopeId: string): Promise<void> {
    this.rec.record(`store.removeQueued(${this.rec.labelEnv(envelopeId)})`);
    await this.inner.removeQueued(envelopeId);
  }

  async purgeExpired(nowMs?: number): Promise<{ removedQueue: number; removedSeen: number }> {
    const res = await this.inner.purgeExpired(nowMs);
    this.rec.record(`store.purgeExpired()->q=${res.removedQueue},s=${res.removedSeen}`);
    return res;
  }

  async purgeEnvelopes(envelopeIds: readonly string[]): Promise<number> {
    const n = await this.inner.purgeEnvelopes(envelopeIds);
    this.rec.record(`store.purgeEnvelopes(${envelopeIds.length})->${n}`);
    return n;
  }

  getStats(nowMs?: number): Promise<MeshRelayStats> {
    return this.inner.getStats(nowMs);
  }

  async upsertMediaTransfer(record: MeshMediaTransferRecord): Promise<void> {
    this.rec.record(`store.upsertMediaTransfer(${record.transferId},${record.direction},${record.peerId},${record.activeTransport},${record.state},ack="${record.ackedBitmap}")`);
    await this.inner.upsertMediaTransfer(record);
  }

  getMediaTransfer(transferId: string): Promise<MeshMediaTransferRecord | null> {
    return this.inner.getMediaTransfer(transferId);
  }

  listMediaTransfers(state?: MeshMediaTransferRecord["state"]): Promise<MeshMediaTransferRecord[]> {
    return this.inner.listMediaTransfers(state);
  }

  async deleteMediaTransfer(transferId: string): Promise<void> {
    this.rec.record(`store.deleteMediaTransfer(${transferId})`);
    await this.inner.deleteMediaTransfer(transferId);
  }

  async getSettings(): Promise<MeshSettings> {
    const s = await this.inner.getSettings();
    this.rec.record(`store.getSettings()->enabled=${s.enabled},mode=${s.mode},relay=${s.relayEnabled}`);
    return s;
  }

  async saveSettings(settings: MeshSettings): Promise<void> {
    this.rec.record(`store.saveSettings(enabled=${settings.enabled},mode=${settings.mode},relay=${settings.relayEnabled})`);
    await this.inner.saveSettings(settings);
  }
}

class RecordingMessageStore implements Pick<IMessageStore, "getByClientId" | "insert" | "updateStatus"> {
  readonly rows = new Map<string, LocalMessage>();
  constructor(private readonly rec: SequenceRecorder) {}

  async insert(m: LocalMessage): Promise<void> {
    this.rec.record(`msgStore.insert(${m.id},conv=${m.conversationId},body="${m.plaintext}")`);
    this.rows.set(m.id, { ...m });
  }

  async getByClientId(clientId: string): Promise<LocalMessage | null> {
    for (const m of this.rows.values()) {
      if (m.clientId === clientId) return { ...m };
    }
    return null;
  }

  async updateStatus(id: string, status: MessageStatus): Promise<void> {
    this.rec.record(`msgStore.updateStatus(${id},${status})`);
    const hit = this.rows.get(id);
    if (hit) hit.status = status;
  }
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 12; i++) {
    await Promise.resolve();
  }
}

function makeTextInner(params: {
  kind: "direct_text" | "group_text";
  conversationId: string;
  clientMessageId: string;
  senderUserId: string;
  senderDeviceId: string;
  text: string;
  createdAt: number;
}): Uint8Array {
  return ENCODER.encode(
    JSON.stringify({
      kind: params.kind,
      conversationId: params.conversationId,
      clientMessageId: params.clientMessageId,
      senderUserId: params.senderUserId,
      senderDeviceId: params.senderDeviceId,
      bodyBase64: Buffer.from(params.text, "utf8").toString("base64"),
      createdAt: params.createdAt,
    }),
  );
}

function makeReceiptInner(conversationId: string, clientMessageId: string, deliveredAt: number): Uint8Array {
  return ENCODER.encode(
    JSON.stringify({
      kind: "delivery_receipt",
      conversationId,
      clientMessageId,
      deliveredAt,
    }),
  );
}

function summarizeSnapshot(s: MeshServiceSnapshot): string {
  const peers = s.peers
    .map((p) => `${p.peerId}:${p.transports.join("+")}${p.pairedClassicBt ? "*" : ""}`)
    .sort()
    .join(",");
  return `snapshot(active=${s.active},srv=${s.serverReachable},ovr=${s.manualOverrideActive},peers=[${peers}],run=${s.transportStatus.running})`;
}

const EXPECTED_SEQUENCE: readonly string[] = [
  "--- phase:initialize ---",
  "store.getSettings()->enabled=false,mode=auto_fallback,relay=true",
  "transport.getCapabilities()",
  "transport.onPeerFound(register)",
  "transport.onPeerLost(register)",
  "transport.onPacketReceived(register)",
  "transport.onPairStateChanged(register)",
  "transport.onTransportStatusChanged(register)",
  "store.saveSettings(enabled=true,mode=auto_fallback,relay=true)",
  "snapshot(active=false,srv=true,ovr=false,peers=[],run=false)",
  "transport.start(enabled=true,mode=auto_fallback,relay=true)",
  "transport.getStatus()->running=true,peers=2",
  "transport.getPeers()->[peer-pre,peer-ble]",
  "snapshot(active=true,srv=false,ovr=false,peers=[peer-ble:ble,peer-pre:lan+ble],run=true)",
  "transport.start(enabled=true,mode=auto_fallback,relay=true)",
  "transport.getStatus()->running=true,peers=2",
  "transport.getPeers()->[peer-pre,peer-ble]",
  "snapshot(active=true,srv=false,ovr=true,peers=[peer-ble:ble,peer-pre:lan+ble],run=true)",
  "transport.start(enabled=true,mode=auto_fallback,relay=true)",
  "transport.getStatus()->running=true,peers=2",
  "transport.getPeers()->[peer-pre,peer-ble]",
  "snapshot(active=true,srv=true,ovr=true,peers=[peer-ble:ble,peer-pre:lan+ble],run=true)",
  "transport.stop()",
  "snapshot(active=false,srv=true,ovr=false,peers=[],run=false)",
  "transport.start(enabled=true,mode=auto_fallback,relay=true)",
  "transport.getStatus()->running=true,peers=2",
  "transport.getPeers()->[peer-pre,peer-ble]",
  "snapshot(active=true,srv=false,ovr=false,peers=[peer-ble:ble,peer-pre:lan+ble],run=true)",
  "store.saveSettings(enabled=true,mode=always_on,relay=true)",
  "transport.start(enabled=true,mode=always_on,relay=true)",
  "transport.getStatus()->running=true,peers=2",
  "transport.getPeers()->[peer-pre,peer-ble]",
  "snapshot(active=true,srv=false,ovr=false,peers=[peer-ble:ble,peer-pre:lan+ble],run=true)",
  "transport.start(enabled=true,mode=always_on,relay=true)",
  "transport.getStatus()->running=true,peers=2",
  "transport.getPeers()->[peer-pre,peer-ble]",
  "snapshot(active=true,srv=true,ovr=false,peers=[peer-ble:ble,peer-pre:lan+ble],run=true)",
  "--- phase:receive-and-relay ---",
  "event.packetReceived(peer-pre,lan,in-relay(DIRECT_TEXT,hop=0/3,ttl=120,bytes=92))",
  "store.markSeen(in-relay,ttlMs=120000)",
  "store.enqueue(in-relay,isOwn=false,isMedia=false,hop=1/3,accepted=true)",
  "transport.sendPacket(peer-ble,ble,in-relay(DIRECT_TEXT,hop=1/3,ttl=120,bytes=92))",
  "event.packetReceived(peer-ble,ble,in-relay(DIRECT_TEXT,hop=0/3,ttl=120,bytes=92))",
  "store.markSeen(in-maxhop,ttlMs=120000)",
  "store.markSeen(in-dm,ttlMs=300000)",
  "msgStore.insert(mesh-dm-in-1,conv=conv-1,body=\"hello-mesh\")",
  "cb.onIncomingMessage(mesh-dm-in-1,\"hello-mesh\")",
  "store.markSeen(in-dm-dup,ttlMs=300000)",
  "store.markSeen(in-grp-tomb,ttlMs=300000)",
  "store.enqueue(in-grp-tomb,isOwn=false,isMedia=false,hop=1/3,accepted=true)",
  "transport.sendPacket(peer-ble,ble,in-grp-tomb(GROUP_TEXT,hop=1/3,ttl=300,bytes=254))",
  "store.markSeen(in-rcpt,ttlMs=300000)",
  "msgStore.updateStatus(mesh-dm-in-1,delivered)",
  "--- phase:send ---",
  "store.markSeen(env#1,ttlMs=86400000)",
  "store.enqueue(env#1,isOwn=true,isMedia=false,hop=0/4,accepted=true)",
  "transport.sendPacket(peer-pre,lan,env#1(DIRECT_TEXT,hop=0/4,ttl=86400,bytes=258))",
  "transport.sendPacket(peer-ble,ble,env#1(DIRECT_TEXT,hop=0/4,ttl=86400,bytes=258))",
  "store.markSeen(env#2,ttlMs=86400000)",
  "store.enqueue(env#2,isOwn=true,isMedia=false,hop=0/4,accepted=true)",
  "transport.sendPacket(peer-pre,lan,env#2(GROUP_TEXT,hop=0/4,ttl=86400,bytes=261))",
  "transport.sendPacket(peer-ble,ble,env#2(GROUP_TEXT,hop=0/4,ttl=86400,bytes=261))",
  "store.markSeen(env#3,ttlMs=86400000)",
  "store.enqueue(env#3,isOwn=true,isMedia=false,hop=0/4,accepted=true)",
  "transport.sendPacket(peer-pre,lan,env#3(DELIVERY_RECEIPT,hop=0/4,ttl=86400,bytes=189))",
  "transport.sendPacket(peer-ble,ble,env#3(DELIVERY_RECEIPT,hop=0/4,ttl=86400,bytes=189))",
  "store.upsertMediaTransfer(tx-out-1,outgoing,peer-ble,ble,transferring,ack=\"\")",
  "transport.sendPacket(peer-ble,ble,env#4(MEDIA_MANIFEST,hop=0/4,ttl=86400,bytes=301))",
  "transport.sendPacket(peer-ble,ble,env#5(MEDIA_CHUNK,hop=0/4,ttl=86400,bytes=146))",
  "transport.sendPacket(peer-ble,ble,env#6(MEDIA_CHUNK,hop=0/4,ttl=86400,bytes=142))",
  "ret.sendMedia(chunks=2,transports=[ble])",
  "transport.sendBestEffort(peer-ble,env#7(GOSSIP_INV,hop=0/1,ttl=60,bytes=102))->ble",
  "ret.ping(peer=peer-ble,transport=ble,elapsedMs=17,bytes=102)",
  "--- phase:ble-pairing ---",
  "ret.speedupBefore=true",
  "transport.makeDiscoverable(90)->true",
  "ret.discoverable=true",
  "transport.requestClassicPair(peer-ble)->true",
  "snapshot(active=true,srv=true,ovr=false,peers=[peer-ble:ble+classic_bt*,peer-pre:lan+ble],run=true)",
  "store.upsertMediaTransfer(tx-out-1,outgoing,peer-ble,classic_bt,transferring,ack=\"\")",
  "ret.upgradePair=true",
  "ret.speedupAfter=false",
  "store.markSeen(in-media-ack,ttlMs=119983)",
  "store.upsertMediaTransfer(tx-out-1,outgoing,peer-ble,classic_bt,completed,ack=\"0-1\")",
  "store.markSeen(in-media-manifest,ttlMs=119983)",
  "store.upsertMediaTransfer(tx-in-1,incoming,peer-pre,lan,transferring,ack=\"\")",
  "store.markSeen(in-media-chunk,ttlMs=119983)",
  "store.upsertMediaTransfer(tx-in-1,incoming,peer-pre,lan,completed,ack=\"0\")",
  "transport.sendPacket(peer-pre,lan,env#8(MEDIA_ACK,hop=0/4,ttl=86400,bytes=184))",
  "cb.onIncomingMediaComplete(tx-in-1,seq-incoming/tx-in-1-clip.genc)",
  "event.peerFound(peer-ble2,[ble],paired=false)",
  "snapshot(active=true,srv=true,ovr=false,peers=[peer-ble2:ble,peer-ble:ble+classic_bt*,peer-pre:lan+ble],run=true)",
  "transport.sendPacket(peer-ble2,ble,env#1(DIRECT_TEXT,hop=0/4,ttl=86400,bytes=258))",
  "transport.sendPacket(peer-ble2,ble,env#2(GROUP_TEXT,hop=0/4,ttl=86400,bytes=261))",
  "transport.sendPacket(peer-ble2,ble,env#3(DELIVERY_RECEIPT,hop=0/4,ttl=86400,bytes=189))",
  "transport.sendPacket(peer-ble2,ble,in-relay(DIRECT_TEXT,hop=1/3,ttl=120,bytes=92))",
  "transport.sendPacket(peer-ble2,ble,in-grp-tomb(GROUP_TEXT,hop=1/3,ttl=300,bytes=254))",
  "store.upsertMediaTransfer(tx-out-2,outgoing,peer-ble2,ble,transferring,ack=\"\")",
  "transport.sendPacket(peer-ble2,ble,env#9(MEDIA_MANIFEST,hop=0/4,ttl=86400,bytes=311))",
  "transport.sendPacket(peer-ble2,ble,env#10(MEDIA_CHUNK,hop=0/4,ttl=86400,bytes=140))",
  "event.pairStateChanged(peer-ble2,bonded)",
  "snapshot(active=true,srv=true,ovr=false,peers=[peer-ble2:ble+classic_bt*,peer-ble:ble+classic_bt*,peer-pre:lan+ble],run=true)",
  "store.upsertMediaTransfer(tx-out-2,outgoing,peer-ble2,classic_bt,transferring,ack=\"\")",
  "--- phase:peer-churn ---",
  "event.peerLost(peer-ble2)",
  "snapshot(active=true,srv=true,ovr=false,peers=[peer-ble:ble+classic_bt*,peer-pre:lan+ble],run=true)",
  "event.peerFound(peer-ble2,[classic_bt,ble],paired=true)",
  "snapshot(active=true,srv=true,ovr=false,peers=[peer-ble2:classic_bt+ble*,peer-ble:ble+classic_bt*,peer-pre:lan+ble],run=true)",
  "transport.sendPacket(peer-ble2,classic_bt,env#1(DIRECT_TEXT,hop=0/4,ttl=86400,bytes=258))",
  "transport.sendPacket(peer-ble2,classic_bt,env#2(GROUP_TEXT,hop=0/4,ttl=86400,bytes=261))",
  "transport.sendPacket(peer-ble2,classic_bt,env#3(DELIVERY_RECEIPT,hop=0/4,ttl=86400,bytes=189))",
  "transport.sendPacket(peer-ble2,classic_bt,in-relay(DIRECT_TEXT,hop=1/3,ttl=120,bytes=92))",
  "transport.sendPacket(peer-ble2,classic_bt,in-grp-tomb(GROUP_TEXT,hop=1/3,ttl=300,bytes=254))",
  "transport.getPeers()->[peer-pre]",
  "snapshot(active=true,srv=true,ovr=false,peers=[peer-pre:lan],run=true)",
  "event.transportStatusChanged(running=true,peers=1,[lan])",
  "snapshot(active=true,srv=true,ovr=false,peers=[peer-pre:lan],run=true)",
  "store.purgeExpired()->q=1,s=5",
  "event.peerFound(peer-flaky,[ble],paired=false)",
  "snapshot(active=true,srv=true,ovr=false,peers=[peer-flaky:ble,peer-pre:lan],run=true)",
  "transport.sendPacket(peer-flaky,ble,env#1(DIRECT_TEXT,hop=0/4,ttl=86400,bytes=258))",
  "transport.sendPacket(peer-flaky,ble,env#2(GROUP_TEXT,hop=0/4,ttl=86400,bytes=261))",
  "transport.sendPacket(peer-flaky,ble,env#3(DELIVERY_RECEIPT,hop=0/4,ttl=86400,bytes=189))",
  "transport.sendPacket(peer-flaky,ble,in-grp-tomb(GROUP_TEXT,hop=1/3,ttl=300,bytes=254))",
  "store.markSeen(env#11,ttlMs=86399983)",
  "store.enqueue(env#11,isOwn=true,isMedia=false,hop=0/4,accepted=true)",
  "transport.sendPacket(peer-pre,lan,env#11(DIRECT_TEXT,hop=0/4,ttl=86400,bytes=266))",
  "transport.sendPacket(peer-flaky,ble,env#11(DIRECT_TEXT,hop=0/4,ttl=86400,bytes=266))->THROW",
  "--- phase:stop-and-dispose ---",
  "transport.stop()",
  "snapshot(active=false,srv=true,ovr=false,peers=[],run=false)",
  "snapshot(active=false,srv=true,ovr=false,peers=[],run=false)",
  "transport.onTransportStatusChanged(unsub)",
  "transport.onPairStateChanged(unsub)",
  "transport.onPacketReceived(unsub)",
  "transport.onPeerLost(unsub)",
  "transport.onPeerFound(unsub)",
  "event.peerFound(peer-after-dispose,[lan],paired=false)"
];

describe("MeshRelayService transport & event sequence", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(START_MS);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("pins the full ordered call, listener, store, snapshot, and event sequence", async () => {
    const rec = new SequenceRecorder();
    const transport = new RecordingMeshTransport(rec);
    const store = new RecordingMeshRelayStore(rec);
    const messageStore = new RecordingMessageStore(rec);
    const fileIO = new InMemoryMeshFileIO();
    const tombstoned = new Set<string>(["tomb-grp-1"]);

    let clockMs = START_MS;
    const nowSec = () => Math.floor(clockMs / 1000);

    const svc = new MeshRelayService({
      transport,
      store,
      messageStore,
      isTombstoned: async (id) => tombstoned.has(id),
      fileIO,
      incomingMediaDir: "seq-incoming",
      powDifficultyBits: POW_BITS,
      nowMs: () => clockMs,
      onIncomingMessage: (m) => rec.record(`cb.onIncomingMessage(${m.id},"${m.plaintext}")`),
      onIncomingMediaComplete: (info) => rec.record(`cb.onIncomingMediaComplete(${info.transferId},${info.destUri})`),
    });

    svc.registerRoute({ conversationId: "conv-1", kind: "direct", sharedSecret: DIRECT_SECRET });
    svc.registerRoute({ conversationId: "grp-1", kind: "group", sharedSecret: GROUP_SECRET });

    const unsubSnap = svc.subscribe((snap) => rec.record(summarizeSnapshot(snap)));

    // 1. Initialize with default OFF settings, then transition to auto_fallback offline
    rec.record("--- phase:initialize ---");
    await svc.initialize();

    transport.peers = [
      { peerId: "peer-pre", transports: ["lan", "ble"], lastSeenAt: clockMs },
      { peerId: "peer-ble", transports: ["ble"], pairedClassicBt: false, lastSeenAt: clockMs },
    ];
    await svc.updateSettings({ enabled: true, mode: "auto_fallback" });
    await svc.onServerReachabilityChanged(false);

    // Manual override keeps radios on while server reachable
    await svc.setManualOverride(true);
    await svc.onServerReachabilityChanged(true);
    await svc.setManualOverride(false);
    await svc.onServerReachabilityChanged(false);

    // Stay active in always_on even when server becomes reachable
    await svc.updateSettings({ mode: "always_on" });
    await svc.onServerReachabilityChanged(true);

    // 2. Receive and relay frames: relayable, duplicate, expired, hop-exhausted, direct, dup direct, tombstoned group, receipt
    rec.record("--- phase:receive-and-relay ---");
    const relayEnv = createMeshEnvelope({
      flags: MeshEnvelopeFlags.DIRECT_TEXT,
      sharedSecret: STRANGER_SECRET,
      innerPayload: ENCODER.encode("opaque-relay"),
      maxHops: 3,
      ttlSeconds: 120,
      createdAt: nowSec(),
      difficultyBits: POW_BITS,
    });
    rec.pinEnv(bytesToHex(relayEnv.envelopeId), "in-relay");
    const relayBytes = encodeMeshEnvelope(relayEnv);

    transport.emitPacketReceived({
      peerId: "peer-pre",
      transport: "lan",
      data: relayBytes,
      receivedAt: clockMs,
    });
    await flushMicrotasks();

    // Duplicate must be ignored
    transport.emitPacketReceived({
      peerId: "peer-ble",
      transport: "ble",
      data: relayBytes,
      receivedAt: clockMs,
    });
    await flushMicrotasks();

    // Expired TTL must be ignored
    const expiredEnv = createMeshEnvelope({
      flags: MeshEnvelopeFlags.DIRECT_TEXT,
      sharedSecret: STRANGER_SECRET,
      innerPayload: ENCODER.encode("expired"),
      maxHops: 3,
      ttlSeconds: 10,
      createdAt: nowSec() - 60,
      difficultyBits: POW_BITS,
    });
    rec.pinEnv(bytesToHex(expiredEnv.envelopeId), "in-expired");
    await svc.handleIncomingPacket({
      peerId: "peer-pre",
      transport: "lan",
      data: encodeMeshEnvelope(expiredEnv),
      receivedAt: clockMs,
    });

    // Hop-exhausted frame: marked seen, not relayed
    const maxHopEnv = createMeshEnvelope({
      flags: MeshEnvelopeFlags.DIRECT_TEXT,
      sharedSecret: STRANGER_SECRET,
      innerPayload: ENCODER.encode("hop-limit"),
      maxHops: 2,
      ttlSeconds: 120,
      createdAt: nowSec(),
      difficultyBits: POW_BITS,
    });
    maxHopEnv.hopCount = 2;
    rec.pinEnv(bytesToHex(maxHopEnv.envelopeId), "in-maxhop");
    await svc.handleIncomingPacket({
      peerId: "peer-pre",
      transport: "lan",
      data: encodeMeshEnvelope(maxHopEnv),
      receivedAt: clockMs,
    });

    // Addressed DIRECT_TEXT
    const directInEnv = createMeshEnvelope({
      flags: MeshEnvelopeFlags.DIRECT_TEXT,
      sharedSecret: DIRECT_SECRET,
      innerPayload: makeTextInner({
        kind: "direct_text",
        conversationId: "conv-1",
        clientMessageId: "dm-in-1",
        senderUserId: "bob",
        senderDeviceId: "bob-d1",
        text: "hello-mesh",
        createdAt: clockMs,
      }),
      maxHops: 3,
      ttlSeconds: 300,
      createdAt: nowSec(),
      difficultyBits: POW_BITS,
    });
    rec.pinEnv(bytesToHex(directInEnv.envelopeId), "in-dm");
    await svc.handleIncomingPacket({
      peerId: "peer-pre",
      transport: "lan",
      data: encodeMeshEnvelope(directInEnv),
      receivedAt: clockMs,
    });

    // Duplicate clientMessageId in a fresh envelope (must skip insert & callback)
    const directDupEnv = createMeshEnvelope({
      flags: MeshEnvelopeFlags.DIRECT_TEXT,
      sharedSecret: DIRECT_SECRET,
      innerPayload: makeTextInner({
        kind: "direct_text",
        conversationId: "conv-1",
        clientMessageId: "dm-in-1",
        senderUserId: "bob",
        senderDeviceId: "bob-d1",
        text: "hello-mesh-dup",
        createdAt: clockMs,
      }),
      maxHops: 3,
      ttlSeconds: 300,
      createdAt: nowSec(),
      difficultyBits: POW_BITS,
    });
    rec.pinEnv(bytesToHex(directDupEnv.envelopeId), "in-dm-dup");
    await svc.handleIncomingPacket({
      peerId: "peer-pre",
      transport: "lan",
      data: encodeMeshEnvelope(directDupEnv),
      receivedAt: clockMs,
    });

    // Tombstoned GROUP_TEXT (must skip insert & callback)
    const grpTombEnv = createMeshEnvelope({
      flags: MeshEnvelopeFlags.GROUP_TEXT,
      sharedSecret: GROUP_SECRET,
      innerPayload: makeTextInner({
        kind: "group_text",
        conversationId: "grp-1",
        clientMessageId: "tomb-grp-1",
        senderUserId: "bob",
        senderDeviceId: "bob-d1",
        text: "gone",
        createdAt: clockMs,
      }),
      maxHops: 3,
      ttlSeconds: 300,
      createdAt: nowSec(),
      difficultyBits: POW_BITS,
    });
    rec.pinEnv(bytesToHex(grpTombEnv.envelopeId), "in-grp-tomb");
    await svc.handleIncomingPacket({
      peerId: "peer-pre",
      transport: "lan",
      data: encodeMeshEnvelope(grpTombEnv),
      receivedAt: clockMs,
    });

    // Delivery receipt for dm-in-1
    const rcptEnv = createMeshEnvelope({
      flags: MeshEnvelopeFlags.DELIVERY_RECEIPT,
      sharedSecret: DIRECT_SECRET,
      innerPayload: makeReceiptInner("conv-1", "dm-in-1", clockMs),
      maxHops: 3,
      ttlSeconds: 300,
      createdAt: nowSec(),
      difficultyBits: POW_BITS,
    });
    rec.pinEnv(bytesToHex(rcptEnv.envelopeId), "in-rcpt");
    await svc.handleIncomingPacket({
      peerId: "peer-pre",
      transport: "lan",
      data: encodeMeshEnvelope(rcptEnv),
      receivedAt: clockMs,
    });

    // 3. Send text, group text, receipt, media, and diagnostics ping
    rec.record("--- phase:send ---");
    await svc.sendDirectText({
      conversationId: "conv-1",
      clientMessageId: "dm-out-1",
      senderUserId: "alice",
      senderDeviceId: "alice-d1",
      sharedSecret: DIRECT_SECRET,
      payloadBytes: ENCODER.encode("hi-bob"),
    });
    await svc.sendGroupText({
      groupId: "grp-1",
      clientMessageId: "grp-out-1",
      senderUserId: "alice",
      senderDeviceId: "alice-d1",
      sharedSecret: GROUP_SECRET,
      payloadBytes: ENCODER.encode("hi-group"),
    });
    await svc.sendDeliveryReceipt({
      conversationId: "conv-1",
      clientMessageId: "dm-in-1",
      sharedSecret: DIRECT_SECRET,
    });

    // Outgoing media over unpaired BLE peer (2 small chunks)
    const mediaBytes = new Uint8Array(20).fill(0x5a);
    await fileIO.seedBytes("mem://out-photo.genc", mediaBytes);
    const sendMediaRes = await svc.sendMedia({
      peerId: "peer-ble",
      sharedSecret: DIRECT_SECRET,
      transferId: "tx-out-1",
      sourceUri: "mem://out-photo.genc",
      fileName: "photo.genc",
      mimeType: "image/jpeg",
      chunkSize: 12,
    });
    rec.record(`ret.sendMedia(chunks=${sendMediaRes.chunksSent},transports=[${sendMediaRes.transportsUsed.join(",")}])`);

    // Diagnostics ping with deterministic latency
    transport.onSendBestEffortHook = () => {
      clockMs += 17;
      vi.setSystemTime(clockMs);
    };
    const pingRes = await svc.sendDiagnosticsPing("peer-ble");
    transport.onSendBestEffortHook = undefined;
    rec.record(`ret.ping(peer=${pingRes.peerId},transport=${pingRes.transport},elapsedMs=${pingRes.elapsedMs},bytes=${pingRes.sentBytes})`);

    // 4. BLE speed-up, pairing, upgrade on bonded event, and discoverability
    rec.record("--- phase:ble-pairing ---");
    rec.record(`ret.speedupBefore=${svc.checkBleMediaSpeedup("peer-ble").shouldPrompt}`);
    rec.record(`ret.discoverable=${await svc.makeBluetoothDiscoverable(90)}`);
    rec.record(`ret.upgradePair=${await svc.upgradePeerToClassicBt("peer-ble")}`);
    rec.record(`ret.speedupAfter=${svc.checkBleMediaSpeedup("peer-ble").shouldPrompt}`);

    // Incoming MEDIA_ACK completing tx-out-1
    const ackEnv = createMeshEnvelope({
      flags: MeshEnvelopeFlags.MEDIA_ACK,
      sharedSecret: DIRECT_SECRET,
      innerPayload: encodeMediaAck({
        transferId: "tx-out-1",
        highestContiguousIndex: 1,
        receivedIndices: [0, 1],
        complete: true,
        verified: true,
      }),
      maxHops: 1,
      ttlSeconds: 120,
      createdAt: nowSec(),
      difficultyBits: POW_BITS,
    });
    rec.pinEnv(bytesToHex(ackEnv.envelopeId), "in-media-ack");
    await svc.handleIncomingPacket({
      peerId: "peer-ble",
      transport: "classic_bt",
      data: encodeMeshEnvelope(ackEnv),
      receivedAt: clockMs,
    });

    // Incoming MEDIA_MANIFEST + MEDIA_CHUNK
    const inMediaData = new Uint8Array(8).fill(0x33);
    const inSha = bytesToHex(sha256(inMediaData));
    const manifestEnv = createMeshEnvelope({
      flags: MeshEnvelopeFlags.MEDIA_MANIFEST,
      sharedSecret: DIRECT_SECRET,
      innerPayload: encodeMediaManifest({
        transferId: "tx-in-1",
        fileName: "clip.genc",
        mimeType: "application/octet-stream",
        totalBytes: inMediaData.byteLength,
        chunkSize: 8,
        totalChunks: 1,
        fileSha256Hex: inSha,
      }),
      maxHops: 1,
      ttlSeconds: 120,
      createdAt: nowSec(),
      difficultyBits: POW_BITS,
    });
    rec.pinEnv(bytesToHex(manifestEnv.envelopeId), "in-media-manifest");
    await svc.handleIncomingPacket({
      peerId: "peer-pre",
      transport: "lan",
      data: encodeMeshEnvelope(manifestEnv),
      receivedAt: clockMs,
    });

    const chunkEnv = createMeshEnvelope({
      flags: MeshEnvelopeFlags.MEDIA_CHUNK,
      sharedSecret: DIRECT_SECRET,
      innerPayload: encodeMediaChunk({
        transferId: "tx-in-1",
        chunkIndex: 0,
        totalChunks: 1,
        chunkSha256Hex: inSha,
        data: inMediaData,
      }),
      maxHops: 1,
      ttlSeconds: 120,
      createdAt: nowSec(),
      difficultyBits: POW_BITS,
    });
    rec.pinEnv(bytesToHex(chunkEnv.envelopeId), "in-media-chunk");
    await svc.handleIncomingPacket({
      peerId: "peer-pre",
      transport: "lan",
      data: encodeMeshEnvelope(chunkEnv),
      receivedAt: clockMs,
    });

    // Second BLE peer bonded via transport event upgrades active outgoing transfer
    transport.emitPeerFound({ peerId: "peer-ble2", transports: ["ble"], pairedClassicBt: false, lastSeenAt: clockMs });
    await flushMicrotasks();
    await fileIO.seedBytes("mem://out-2.genc", new Uint8Array(6).fill(0x42));
    await svc.sendMedia({
      peerId: "peer-ble2",
      sharedSecret: DIRECT_SECRET,
      transferId: "tx-out-2",
      sourceUri: "mem://out-2.genc",
      fileName: "two.genc",
      mimeType: "application/octet-stream",
      chunkSize: 6,
    });
    transport.emitPairStateChanged({ peerId: "peer-ble2", state: "bonded" });
    await flushMicrotasks();

    // 5. Peer churn, refreshPeers, transport status change, and purgeExpired
    rec.record("--- phase:peer-churn ---");
    transport.emitPeerLost("peer-ble2");
    transport.emitPeerFound({ peerId: "peer-ble2", transports: ["classic_bt", "ble"], pairedClassicBt: true, lastSeenAt: clockMs });
    await flushMicrotasks();
    transport.peers = [{ peerId: "peer-pre", transports: ["lan"], lastSeenAt: clockMs }];
    await svc.refreshPeers();
    transport.emitTransportStatusChanged({ running: true, activeTransports: ["lan"], peerCount: 1 });

    // Advance fake clock past the 120s TTL of in-relay / in-maxhop and purge
    clockMs += 150_000;
    vi.setSystemTime(clockMs);
    await svc.purgeExpired();

    // Transient send error isolation during sendDirectText
    transport.emitPeerFound({ peerId: "peer-flaky", transports: ["ble"], pairedClassicBt: false, lastSeenAt: clockMs });
    await flushMicrotasks();
    transport.failSendPacketFor.add("peer-flaky");
    await svc.sendDirectText({
      conversationId: "conv-1",
      clientMessageId: "dm-out-flaky",
      senderUserId: "alice",
      senderDeviceId: "alice-d1",
      sharedSecret: DIRECT_SECRET,
      payloadBytes: ENCODER.encode("flaky-msg"),
    });
    transport.failSendPacketFor.delete("peer-flaky");

    // 6. Stop then dispose; post-dispose events must be ignored
    rec.record("--- phase:stop-and-dispose ---");
    await svc.stop();
    await svc.dispose();
    transport.emitPeerFound({ peerId: "peer-after-dispose", transports: ["lan"], lastSeenAt: clockMs });
    await flushMicrotasks();
    unsubSnap();

    expect(vi.getTimerCount()).toBe(0);
    expect(rec.events).toEqual(EXPECTED_SEQUENCE);
  });
});

