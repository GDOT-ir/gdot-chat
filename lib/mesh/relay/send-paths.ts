/**
 * Outgoing mesh send paths: direct/group text, delivery receipts, chunked media, diagnostics ping.
 */
import {
  encodeMediaChunk,
  encodeMediaManifest,
  MESH_MEDIA_DEFAULT_CHUNK_SIZE,
} from "../mesh-media-transfer";
import {
  MeshEnvelopeFlags,
  selectFastestTransport,
  settingsToEnabledMap,
  type MeshMediaManifest,
  type MeshTransportKind,
} from "../mesh-types";
import {
  buildEncodedEnvelopeFrame,
  encodeReceiptInnerPayload,
  encodeTextInnerPayload,
  encodeUtf8String,
} from "./frame-codec";
import type { MeshRelayHost } from "./host";
import { sendDirectToPeer } from "./peer-transport";
import { buildRelayQueueItem } from "./queue-policy";
import { choosePeerTransport } from "./routing-and-rate-limit";
import { resolveEnvelopeTiming } from "./ttl-and-hops";
import type { MeshDiagnosticsPingResult } from "./types";

async function sendOwnEnvelope(
  host: MeshRelayHost,
  params: {
    flags: number;
    sharedSecret: Uint8Array;
    innerBytes: Uint8Array;
    isMedia: boolean;
    maxHops?: number;
    ttlSeconds?: number;
  },
): Promise<{ envelopeIdHex: string; sentToPeers: string[] }> {
  const nowMs = host.nowMs();
  const timing = resolveEnvelopeTiming(nowMs, params);
  const { envelope, encoded, envelopeIdHex } = buildEncodedEnvelopeFrame({
    flags: params.flags,
    sharedSecret: params.sharedSecret,
    innerBytes: params.innerBytes,
    maxHops: timing.maxHops,
    ttlSeconds: timing.ttlSeconds,
    createdAtSec: timing.nowSec,
    difficultyBits: host.powDifficultyBits,
  });

  const settings = host.getSettings();
  await host.store.markSeen(envelopeIdHex, nowMs, timing.expiresAtMs);
  await host.store.enqueue(
    buildRelayQueueItem({
      envelopeId: envelopeIdHex,
      isOwn: true,
      isMedia: params.isMedia,
      hopCount: envelope.hopCount,
      maxHops: envelope.maxHops,
      expiresAt: timing.expiresAtMs,
      createdAt: nowMs,
      envelopeBlob: encoded,
    }),
    {
      relayTextMaxBytes: settings.relayTextMaxBytes,
      relayMediaMaxBytes: settings.relayMediaMaxBytes,
    },
  );

  const sentToPeers: string[] = [];
  if (host.isActive()) {
    for (const peer of host.peers.values()) {
      try {
        await sendDirectToPeer(host, peer.peerId, encoded);
        host.sentToPeer.mark(peer.peerId, envelopeIdHex);
        sentToPeers.push(peer.peerId);
      } catch {
        // Peer may have moved out of range; remains queued for next peer.
      }
    }
  }
  return { envelopeIdHex, sentToPeers };
}

export async function sendDirectText(
  host: MeshRelayHost,
  params: {
    conversationId: string;
    clientMessageId: string;
    senderUserId: string;
    senderDeviceId: string;
    sharedSecret: Uint8Array;
    payloadBytes: Uint8Array;
    createdAt?: number;
    maxHops?: number;
    ttlSeconds?: number;
  },
): Promise<{ envelopeIdHex: string; sentToPeers: string[] }> {
  return sendOwnEnvelope(host, {
    flags: MeshEnvelopeFlags.DIRECT_TEXT,
    sharedSecret: params.sharedSecret,
    innerBytes: encodeTextInnerPayload({
      kind: "direct_text",
      conversationId: params.conversationId,
      clientMessageId: params.clientMessageId,
      senderUserId: params.senderUserId,
      senderDeviceId: params.senderDeviceId,
      payloadBytes: params.payloadBytes,
      createdAt: params.createdAt ?? host.nowMs(),
    }),
    isMedia: false,
    maxHops: params.maxHops,
    ttlSeconds: params.ttlSeconds,
  });
}

export async function sendGroupText(
  host: MeshRelayHost,
  params: {
    groupId: string;
    clientMessageId: string;
    senderUserId: string;
    senderDeviceId: string;
    sharedSecret: Uint8Array;
    payloadBytes: Uint8Array;
    createdAt?: number;
    maxHops?: number;
    ttlSeconds?: number;
  },
): Promise<{ envelopeIdHex: string; sentToPeers: string[] }> {
  return sendOwnEnvelope(host, {
    flags: MeshEnvelopeFlags.GROUP_TEXT,
    sharedSecret: params.sharedSecret,
    innerBytes: encodeTextInnerPayload({
      kind: "group_text",
      conversationId: params.groupId,
      clientMessageId: params.clientMessageId,
      senderUserId: params.senderUserId,
      senderDeviceId: params.senderDeviceId,
      payloadBytes: params.payloadBytes,
      createdAt: params.createdAt ?? host.nowMs(),
    }),
    isMedia: false,
    maxHops: params.maxHops,
    ttlSeconds: params.ttlSeconds,
  });
}

export async function sendDeliveryReceipt(
  host: MeshRelayHost,
  params: {
    conversationId: string;
    clientMessageId: string;
    sharedSecret: Uint8Array;
  },
): Promise<{ envelopeIdHex: string; sentToPeers: string[] }> {
  return sendOwnEnvelope(host, {
    flags: MeshEnvelopeFlags.DELIVERY_RECEIPT,
    sharedSecret: params.sharedSecret,
    innerBytes: encodeReceiptInnerPayload({
      conversationId: params.conversationId,
      clientMessageId: params.clientMessageId,
      deliveredAt: host.nowMs(),
    }),
    isMedia: false,
  });
}

export async function sendMedia(
  host: MeshRelayHost,
  params: {
    peerId: string;
    sharedSecret: Uint8Array;
    transferId: string;
    sourceUri: string;
    fileName: string;
    mimeType: string;
    chunkSize?: number;
  },
): Promise<{
  transferId: string;
  manifest: MeshMediaManifest;
  transportsUsed: MeshTransportKind[];
  chunksSent: number;
}> {
  const settings = host.getSettings();
  const enabledMap = settingsToEnabledMap(settings);
  const initialTransport: MeshTransportKind =
    choosePeerTransport(host.peers.get(params.peerId), settings) ?? "ble";

  const transfer = await host.mediaManager.prepareOutgoingTransfer({
    transferId: params.transferId,
    peerId: params.peerId,
    sourceUri: params.sourceUri,
    fileName: params.fileName,
    mimeType: params.mimeType,
    initialTransport,
    chunkSize: params.chunkSize ?? MESH_MEDIA_DEFAULT_CHUNK_SIZE,
    isRelayed: false,
  });

  host.mediaRouteByTransfer.set(params.transferId, {
    sharedSecret: params.sharedSecret,
    peerId: params.peerId,
  });

  await host.store.upsertMediaTransfer({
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
    updatedAt: host.nowMs(),
  });

  const manifestFrame = buildEncodedEnvelopeFrame({
    flags: MeshEnvelopeFlags.MEDIA_MANIFEST,
    sharedSecret: params.sharedSecret,
    innerBytes: encodeMediaManifest(transfer.manifest),
    createdAtSec: Math.floor(host.nowMs() / 1000),
    difficultyBits: host.powDifficultyBits,
  });
  await sendDirectToPeer(host, params.peerId, manifestFrame.encoded, transfer.activeTransport);

  // Stream chunks one by one from disk, picking up any mid-transfer transport upgrade
  let chunksSent = 0;
  for (let idx = 0; idx < transfer.manifest.totalChunks; idx++) {
    if (transfer.ackedChunks.has(idx)) continue;
    const current = host.mediaManager.getOutgoingTransfer(params.transferId);
    if (!current || current.paused) break;

    const latestPeer = host.peers.get(params.peerId);
    const fastest = latestPeer ? selectFastestTransport(latestPeer, enabledMap) : null;
    if (fastest && fastest !== current.activeTransport) {
      host.mediaManager.upgradeTransferTransport(params.transferId, fastest);
    }

    const chunk = await host.mediaManager.readOutgoingChunk(params.transferId, idx);
    const chunkFrame = buildEncodedEnvelopeFrame({
      flags: MeshEnvelopeFlags.MEDIA_CHUNK,
      sharedSecret: params.sharedSecret,
      innerBytes: encodeMediaChunk(chunk),
      createdAtSec: Math.floor(host.nowMs() / 1000),
      difficultyBits: host.powDifficultyBits,
    });
    await sendDirectToPeer(host, params.peerId, chunkFrame.encoded, current.activeTransport);
    chunksSent++;
  }

  const finalTransfer = host.mediaManager.getOutgoingTransfer(params.transferId);
  return {
    transferId: params.transferId,
    manifest: transfer.manifest,
    transportsUsed: finalTransfer ? [...finalTransfer.transportHistory] : [initialTransport],
    chunksSent,
  };
}

export async function sendDiagnosticsPing(
  host: MeshRelayHost,
  peerId: string,
): Promise<MeshDiagnosticsPingResult> {
  const start = host.nowMs();
  const frame = buildEncodedEnvelopeFrame({
    flags: MeshEnvelopeFlags.GOSSIP_INV,
    sharedSecret: encodeUtf8String("gdot-mesh-diagnostics-ping"),
    innerBytes: encodeUtf8String(JSON.stringify({ ping: start })),
    maxHops: 1,
    ttlSeconds: 60,
    createdAtSec: Math.floor(start / 1000),
    difficultyBits: Math.min(host.powDifficultyBits, 4),
  });
  const transport = await host.transport.sendBestEffort(peerId, frame.encoded);
  const elapsedMs = Math.max(0, host.nowMs() - start);
  return { peerId, transport, sentBytes: frame.encoded.byteLength, elapsedMs };
}

