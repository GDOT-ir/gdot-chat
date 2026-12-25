/**
 * Dispatches decrypted, route-matched mesh payloads (text, receipts, media manifest/chunk/ack).
 */
import { serializeAckedBitmap } from "../../db/mesh-relay-store";
import {
  decodeMediaAck,
  decodeMediaChunk,
  decodeMediaManifest,
  encodeMediaAck,
} from "../mesh-media-transfer";
import { MeshEnvelopeFlags, type MeshEnvelope, type MeshMediaAck } from "../mesh-types";
import {
  buildEncodedEnvelopeFrame,
  buildIncomingMediaDestUri,
  buildLocalMeshMessage,
  decodeInnerBodyBytes,
  decodeReceiptInnerPayload,
  decodeTextInnerPayload,
  decodeUtf8Bytes,
  mergeAckIntoBitmap,
} from "./frame-codec";
import type { MeshRelayHost } from "./host";
import { sendDirectToPeer } from "./peer-transport";
import { shouldSkipIncomingMessage } from "./seen-and-dedup";
import type { MeshRouteEntry } from "./types";

export async function dispatchAddressedPayload(
  host: MeshRelayHost,
  envelope: MeshEnvelope,
  inner: Uint8Array,
  route: MeshRouteEntry,
  fromPeerId: string,
): Promise<void> {
  if (
    envelope.flags === MeshEnvelopeFlags.DIRECT_TEXT ||
    envelope.flags === MeshEnvelopeFlags.GROUP_TEXT
  ) {
    const parsed = decodeTextInnerPayload(inner);
    if (!parsed) return;
    const alreadyStored = host.messageStore
      ? (await host.messageStore.getByClientId(parsed.clientMessageId)) !== null
      : false;
    const tombstoned = host.isTombstoned ? await host.isTombstoned(parsed.clientMessageId) : false;
    if (shouldSkipIncomingMessage({ alreadyStored, tombstoned }).skip) return;

    const bodyBytes = decodeInnerBodyBytes(parsed.bodyBase64);
    const plaintext = route.decryptInner
      ? await route.decryptInner(bodyBytes, parsed)
      : decodeUtf8Bytes(bodyBytes);
    const localMsg = buildLocalMeshMessage(parsed, plaintext);
    if (host.messageStore) await host.messageStore.insert(localMsg);
    host.onIncomingMessage?.(localMsg);
    return;
  }

  if (envelope.flags === MeshEnvelopeFlags.DELIVERY_RECEIPT) {
    const parsed = decodeReceiptInnerPayload(inner);
    if (parsed.clientMessageId && host.messageStore) {
      const existing = await host.messageStore.getByClientId(parsed.clientMessageId);
      if (existing) await host.messageStore.updateStatus(existing.id, "delivered");
    }
    return;
  }

  if (envelope.flags === MeshEnvelopeFlags.MEDIA_MANIFEST) {
    const manifest = decodeMediaManifest(inner);
    if (manifest.transferId && host.isTombstoned && (await host.isTombstoned(manifest.transferId))) return;
    const destUri = buildIncomingMediaDestUri(host.incomingMediaDir, manifest.transferId, manifest.fileName);
    const accepted = await host.mediaManager.beginIncomingTransfer(manifest, destUri, { isOwn: true });
    if (!accepted.accepted) return;

    host.mediaRouteByTransfer.set(manifest.transferId, {
      sharedSecret: route.sharedSecret,
      peerId: fromPeerId,
    });
    await host.store.upsertMediaTransfer({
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
      updatedAt: host.nowMs(),
    });
    return;
  }

  if (envelope.flags === MeshEnvelopeFlags.MEDIA_CHUNK) {
    const chunk = decodeMediaChunk(inner);
    if (!host.mediaManager.getIncomingTransfer(chunk.transferId)) return;
    const ack: MeshMediaAck = await host.mediaManager.receiveChunk(chunk);
    const incoming = host.mediaManager.getIncomingTransfer(chunk.transferId);
    if (incoming) {
      await host.store.upsertMediaTransfer({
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
        updatedAt: host.nowMs(),
      });
    }

    const ackFrame = buildEncodedEnvelopeFrame({
      flags: MeshEnvelopeFlags.MEDIA_ACK,
      sharedSecret: route.sharedSecret,
      innerBytes: encodeMediaAck(ack),
      createdAtSec: Math.floor(host.nowMs() / 1000),
      difficultyBits: host.powDifficultyBits,
    });
    await sendDirectToPeer(host, fromPeerId, ackFrame.encoded).catch(() => undefined);

    if (ack.complete && ack.verified && incoming) {
      host.onIncomingMediaComplete?.({
        transferId: incoming.transferId,
        destUri: incoming.destUri,
        manifest: incoming.manifest,
      });
    }
    return;
  }

  if (envelope.flags === MeshEnvelopeFlags.MEDIA_ACK) {
    const ack = decodeMediaAck(inner);
    host.mediaManager.applyIncomingAck(ack);
    const existing = await host.store.getMediaTransfer(ack.transferId);
    if (existing) {
      await host.store.upsertMediaTransfer({
        ...existing,
        ackedBitmap: mergeAckIntoBitmap(existing.ackedBitmap, ack),
        state: ack.complete ? (ack.verified ? "completed" : "failed") : "transferring",
        updatedAt: host.nowMs(),
      });
    }
  }
}

