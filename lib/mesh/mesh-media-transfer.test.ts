import { describe, expect, it } from "vitest";

import {
  InMemoryMeshFileIO,
  MESH_MEDIA_DEFAULT_CHUNK_SIZE,
  MeshMediaTransferManager,
  MeshRelayMediaCache,
  computeStreamedFileSha256Hex,
  decodeMediaAck,
  decodeMediaChunk,
  decodeMediaManifest,
  encodeMediaAck,
  encodeMediaChunk,
  encodeMediaManifest,
} from "./mesh-media-transfer";

function deterministicChunk(offset: number, length: number): Uint8Array {
  const out = new Uint8Array(length);
  for (let i = 0; i < length; i++) {
    out[i] = ((offset + i) * 31 + 17) & 0xff;
  }
  return out;
}

describe("MeshMediaTransferManager — unlimited streamed resumable media", () => {
  it("streams a >10 MiB direct file in 64 KiB chunks with no size limit and verifies SHA-256", async () => {
    const fileIO = new InMemoryMeshFileIO();
    // 12 MiB + 123 bytes (strictly > 10 MB to prove zero arbitrary file size cap!)
    const totalBytes = 12 * 1024 * 1024 + 123;
    const srcUri = "mem://outgoing/large-video.genc";
    const dstUri = "mem://incoming/large-video.genc";

    await fileIO.seedFromGenerator(srcUri, totalBytes, deterministicChunk);

    const sender = new MeshMediaTransferManager(fileIO);
    const receiver = new MeshMediaTransferManager(fileIO);

    const outgoing = await sender.prepareOutgoingTransfer({
      transferId: "tx-large-video",
      peerId: "peer-bob",
      sourceUri: srcUri,
      fileName: "large-video.mp4.genc",
      mimeType: "video/mp4",
      initialTransport: "lan",
    });

    expect(outgoing.manifest.totalBytes).toBe(totalBytes);
    expect(outgoing.manifest.chunkSize).toBe(MESH_MEDIA_DEFAULT_CHUNK_SIZE);
    expect(outgoing.manifest.totalChunks).toBe(Math.ceil(totalBytes / MESH_MEDIA_DEFAULT_CHUNK_SIZE));

    // Wire round-trip manifest
    const decodedManifest = decodeMediaManifest(encodeMediaManifest(outgoing.manifest));
    const beginRes = await receiver.beginIncomingTransfer(decodedManifest, dstUri, { isOwn: true });
    expect(beginRes.accepted).toBe(true);

    let lastAck = null;
    for (let i = 0; i < outgoing.manifest.totalChunks; i++) {
      const chunk = await sender.readOutgoingChunk("tx-large-video", i);
      const wireChunk = decodeMediaChunk(encodeMediaChunk(chunk));
      const ack = await receiver.receiveChunk(wireChunk);
      const wireAck = decodeMediaAck(encodeMediaAck(ack));
      sender.applyIncomingAck(wireAck);
      lastAck = wireAck;
    }

    expect(lastAck?.complete).toBe(true);
    expect(lastAck?.verified).toBe(true);
    expect(sender.getOutgoingTransfer("tx-large-video")?.completed).toBe(true);

    // Prove whole file was never read or written in a single monolithic buffer
    expect(fileIO.maxSingleReadBytes).toBeLessThanOrEqual(MESH_MEDIA_DEFAULT_CHUNK_SIZE);
    expect(fileIO.maxSingleWriteBytes).toBeLessThanOrEqual(MESH_MEDIA_DEFAULT_CHUNK_SIZE);

    const dstHash = await computeStreamedFileSha256Hex(fileIO, dstUri);
    expect(dstHash.totalBytes).toBe(totalBytes);
    expect(dstHash.sha256Hex).toBe(outgoing.manifest.fileSha256Hex);
  });

  it("supports mid-transfer disconnect + resume from last ACKed chunk and BLE -> Classic BT upgrade", async () => {
    const fileIO = new InMemoryMeshFileIO();
    const totalBytes = 600 * 1024; // 600 KiB -> 10 chunks of 64 KiB
    const srcUri = "mem://outgoing/photo.genc";
    const dstUri = "mem://incoming/photo.genc";
    await fileIO.seedFromGenerator(srcUri, totalBytes, deterministicChunk);

    const sender = new MeshMediaTransferManager(fileIO);
    const receiver = new MeshMediaTransferManager(fileIO);

    // Start over BLE
    const outgoing = await sender.prepareOutgoingTransfer({
      transferId: "tx-ble-upgrade",
      peerId: "peer-carol",
      sourceUri: srcUri,
      fileName: "photo.jpg.genc",
      mimeType: "image/jpeg",
      initialTransport: "ble",
    });
    await receiver.beginIncomingTransfer(outgoing.manifest, dstUri, { isOwn: true });

    // Send first 4 chunks (0..3) over BLE
    const sentIndices: number[] = [];
    for (let i = 0; i < 4; i++) {
      const idx = sender.getNextPendingChunkIndex("tx-ble-upgrade");
      expect(idx).toBe(i);
      sentIndices.push(idx!);
      const chunk = await sender.readOutgoingChunk("tx-ble-upgrade", idx!);
      const ack = await receiver.receiveChunk(chunk);
      sender.applyIncomingAck(ack);
    }

    // Simulate disconnect / pause + user accepting BLE speed-up popup -> Classic BT paired!
    sender.pauseOutgoingTransfer("tx-ble-upgrade");
    expect(sender.getNextPendingChunkIndex("tx-ble-upgrade")).toBeNull();

    sender.upgradeTransferTransport("tx-ble-upgrade", "classic_bt");
    sender.resumeOutgoingTransfer("tx-ble-upgrade");

    // On reconnect, receiver sends its current ACK so sender resumes strictly at chunk 4
    const resumeAck = receiver.buildAck("tx-ble-upgrade");
    expect(resumeAck.highestContiguousIndex).toBe(3);
    sender.applyIncomingAck(resumeAck);

    let nextIdx = sender.getNextPendingChunkIndex("tx-ble-upgrade");
    expect(nextIdx).toBe(4); // Never re-sends chunks 0..3!

    while (nextIdx !== null) {
      sentIndices.push(nextIdx);
      const chunk = await sender.readOutgoingChunk("tx-ble-upgrade", nextIdx);
      const ack = await receiver.receiveChunk(chunk);
      sender.applyIncomingAck(ack);
      nextIdx = sender.getNextPendingChunkIndex("tx-ble-upgrade");
    }

    // Exactly 10 chunks sent total (no duplicate re-sends)
    expect(sentIndices).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
    const finalState = sender.getOutgoingTransfer("tx-ble-upgrade")!;
    expect(finalState.completed).toBe(true);
    expect(finalState.activeTransport).toBe("classic_bt");
    expect(finalState.transportHistory).toEqual(["ble", "classic_bt"]);
    expect(receiver.getIncomingTransfer("tx-ble-upgrade")?.verified).toBe(true);
  });

  it("rejects corrupted chunks via per-chunk SHA-256 verification", async () => {
    const fileIO = new InMemoryMeshFileIO();
    const srcUri = "mem://outgoing/voice.genc";
    const dstUri = "mem://incoming/voice.genc";
    await fileIO.seedFromGenerator(srcUri, 128 * 1024, deterministicChunk);

    const sender = new MeshMediaTransferManager(fileIO);
    const receiver = new MeshMediaTransferManager(fileIO);

    const outgoing = await sender.prepareOutgoingTransfer({
      transferId: "tx-corrupt",
      peerId: "peer-dave",
      sourceUri: srcUri,
      fileName: "voice.m4a.genc",
      mimeType: "audio/mp4",
      initialTransport: "ble",
    });
    await receiver.beginIncomingTransfer(outgoing.manifest, dstUri, { isOwn: true });

    const chunk0 = await sender.readOutgoingChunk("tx-corrupt", 0);
    const corruptedData = chunk0.data.slice();
    corruptedData[42] = corruptedData[42]! ^ 0xff;

    await expect(
      receiver.receiveChunk({ ...chunk0, data: corruptedData }),
    ).rejects.toThrow(/SHA-256 mismatch/i);
  });

  it("enforces configurable relay cache cap and NEVER evicts own direct transfers", async () => {
    const fileIO = new InMemoryMeshFileIO();
    const capBytes = 300 * 1024; // 300 KiB relay cap
    const cache = new MeshRelayMediaCache(fileIO, capBytes);

    // Seed an own direct transfer larger than the relay cap (500 KiB)
    await fileIO.seedFromGenerator("mem://own-1", 500 * 1024, deterministicChunk);
    const ownRes = await cache.register({
      transferId: "own-1",
      uri: "mem://own-1",
      bytes: 500 * 1024,
      isOwn: true,
    });
    expect(ownRes.accepted).toBe(true);
    expect(cache.getRelayedBytesUsed()).toBe(0);

    // Add 2 relayed files (150 KiB each -> fills 300 KiB cap exactly)
    await fileIO.seedFromGenerator("mem://relay-1", 150 * 1024, deterministicChunk);
    await fileIO.seedFromGenerator("mem://relay-2", 150 * 1024, deterministicChunk);
    expect(
      (await cache.register({ transferId: "relay-1", uri: "mem://relay-1", bytes: 150 * 1024, isOwn: false })).accepted,
    ).toBe(true);
    expect(
      (await cache.register({ transferId: "relay-2", uri: "mem://relay-2", bytes: 150 * 1024, isOwn: false })).accepted,
    ).toBe(true);
    expect(cache.getRelayedBytesUsed()).toBe(300 * 1024);

    // Adding a 3rd relayed file (150 KiB) evicts oldest relayed file (relay-1), NEVER own-1
    await fileIO.seedFromGenerator("mem://relay-3", 150 * 1024, deterministicChunk);
    const r3 = await cache.register({
      transferId: "relay-3",
      uri: "mem://relay-3",
      bytes: 150 * 1024,
      isOwn: false,
    });
    expect(r3.accepted).toBe(true);
    expect(r3.evictedIds).toEqual(["relay-1"]);
    expect(await fileIO.exists("mem://relay-1")).toBe(false);
    expect(await fileIO.exists("mem://own-1")).toBe(true);
    expect(cache.getEntry("own-1")).toBeDefined();

    // A single relayed file larger than cap is rejected
    const oversized = await cache.register({
      transferId: "relay-huge",
      uri: "mem://relay-huge",
      bytes: 400 * 1024,
      isOwn: false,
    });
    expect(oversized.accepted).toBe(false);

    // Setting cap to 0 = unlimited
    cache.setMaxRelayBytes(0);
    const unlimitedRes = await cache.register({
      transferId: "relay-huge",
      uri: "mem://relay-huge",
      bytes: 400 * 1024,
      isOwn: false,
    });
    expect(unlimitedRes.accepted).toBe(true);
  });
});
