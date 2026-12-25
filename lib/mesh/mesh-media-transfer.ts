import {
  bytesToHex,
  createFastSha256,
  fastSha256,
  hexToBytes,
} from "@/lib/crypto/fast-crypto";

import type {
  MeshMediaAck,
  MeshMediaChunk,
  MeshMediaManifest,
  MeshTransportKind,
} from "./mesh-types";

export const MESH_MEDIA_DEFAULT_CHUNK_SIZE = 65_536; // 64 KiB
export const MESH_DEFAULT_RELAY_MEDIA_CAP_BYTES = 50 * 1024 * 1024; // 50 MiB

const TEXT_ENCODER = new TextEncoder();
const TEXT_DECODER = new TextDecoder();

/**
 * Disk-streaming file I/O abstraction so large media files (photos, videos,
 * voice notes, arbitrary files) are streamed chunk-by-chunk without loading
 * the entire file into RAM.
 */
export interface MeshFileIO {
  getSize(uri: string): Promise<number>;
  readChunk(uri: string, offset: number, length: number): Promise<Uint8Array>;
  writeChunk(uri: string, offset: number, data: Uint8Array): Promise<void>;
  deleteFile(uri: string): Promise<void>;
  exists(uri: string): Promise<boolean>;
}

/**
 * Sparse block-backed in-memory MeshFileIO for Node/Vitest tests.
 * Tracks maxSingleReadBytes and maxSingleWriteBytes so tests can verify
 * chunked streaming behavior.
 */
export class InMemoryMeshFileIO implements MeshFileIO {
  private readonly files = new Map<string, { size: number; blocks: Map<number, Uint8Array> }>();
  private readonly blockSize: number;
  public maxSingleReadBytes = 0;
  public maxSingleWriteBytes = 0;
  public readCount = 0;
  public writeCount = 0;

  constructor(blockSize: number = MESH_MEDIA_DEFAULT_CHUNK_SIZE) {
    this.blockSize = blockSize;
  }

  /** Seeds a file from a generator or chunk callback without needing a single giant allocation. */
  async seedFromGenerator(
    uri: string,
    totalBytes: number,
    generateChunk: (offset: number, length: number) => Uint8Array,
  ): Promise<void> {
    const blocks = new Map<number, Uint8Array>();
    let offset = 0;
    while (offset < totalBytes) {
      const len = Math.min(this.blockSize, totalBytes - offset);
      const blockIdx = Math.floor(offset / this.blockSize);
      blocks.set(blockIdx, generateChunk(offset, len));
      offset += len;
    }
    this.files.set(uri, { size: totalBytes, blocks });
  }

  async seedBytes(uri: string, data: Uint8Array): Promise<void> {
    await this.seedFromGenerator(uri, data.length, (offset, len) =>
      data.slice(offset, offset + len),
    );
  }

  async getSize(uri: string): Promise<number> {
    const entry = this.files.get(uri);
    if (!entry) throw new Error("File not found: " + uri);
    return entry.size;
  }

  async readChunk(uri: string, offset: number, length: number): Promise<Uint8Array> {
    const entry = this.files.get(uri);
    if (!entry) throw new Error("File not found: " + uri);
    const actualLen = Math.max(0, Math.min(length, entry.size - offset));
    this.readCount += 1;
    if (actualLen > this.maxSingleReadBytes) {
      this.maxSingleReadBytes = actualLen;
    }
    const out = new Uint8Array(actualLen);
    let copied = 0;
    while (copied < actualLen) {
      const pos = offset + copied;
      const blockIdx = Math.floor(pos / this.blockSize);
      const blockOffset = pos % this.blockSize;
      const toCopy = Math.min(actualLen - copied, this.blockSize - blockOffset);
      const block = entry.blocks.get(blockIdx);
      if (block) {
        const available = Math.min(toCopy, Math.max(0, block.length - blockOffset));
        if (available > 0) {
          out.set(block.subarray(blockOffset, blockOffset + available), copied);
        }
      }
      copied += toCopy;
    }
    return out;
  }

  async writeChunk(uri: string, offset: number, data: Uint8Array): Promise<void> {
    this.writeCount += 1;
    if (data.length > this.maxSingleWriteBytes) {
      this.maxSingleWriteBytes = data.length;
    }
    let entry = this.files.get(uri);
    if (!entry) {
      entry = { size: 0, blocks: new Map() };
      this.files.set(uri, entry);
    }
    let written = 0;
    while (written < data.length) {
      const pos = offset + written;
      const blockIdx = Math.floor(pos / this.blockSize);
      const blockOffset = pos % this.blockSize;
      const toWrite = Math.min(data.length - written, this.blockSize - blockOffset);
      let block = entry.blocks.get(blockIdx);
      if (!block) {
        block = new Uint8Array(this.blockSize);
        entry.blocks.set(blockIdx, block);
      }
      block.set(data.subarray(written, written + toWrite), blockOffset);
      written += toWrite;
    }
    if (offset + data.length > entry.size) {
      entry.size = offset + data.length;
    }
  }

  async deleteFile(uri: string): Promise<void> {
    this.files.delete(uri);
  }

  async exists(uri: string): Promise<boolean> {
    return this.files.has(uri);
  }
}

/**
 * Streams a file in fixed-size chunks through incremental SHA-256 so arbitrarily
 * large encrypted .genc files can be hashed with O(chunkSize) RAM.
 */
export async function computeStreamedFileSha256Hex(
  fileIO: MeshFileIO,
  uri: string,
  chunkSize: number = MESH_MEDIA_DEFAULT_CHUNK_SIZE,
): Promise<{ sha256Hex: string; totalBytes: number }> {
  const totalBytes = await fileIO.getSize(uri);
  const hasher = createFastSha256();
  let offset = 0;
  while (offset < totalBytes) {
    const len = Math.min(chunkSize, totalBytes - offset);
    const chunk = await fileIO.readChunk(uri, offset, len);
    hasher.update(chunk);
    offset += chunk.length;
    if (chunk.length === 0) break;
  }
  return {
    sha256Hex: bytesToHex(hasher.digest()),
    totalBytes,
  };
}

// --- Wire Codecs ---

export function encodeMediaManifest(manifest: MeshMediaManifest): Uint8Array {
  return TEXT_ENCODER.encode(JSON.stringify(manifest));
}

export function decodeMediaManifest(bytes: Uint8Array): MeshMediaManifest {
  const parsed = JSON.parse(TEXT_DECODER.decode(bytes)) as MeshMediaManifest;
  if (
    !parsed ||
    typeof parsed.transferId !== "string" ||
    typeof parsed.totalBytes !== "number" ||
    typeof parsed.chunkSize !== "number" ||
    typeof parsed.totalChunks !== "number" ||
    typeof parsed.fileSha256Hex !== "string"
  ) {
    throw new Error("Malformed MeshMediaManifest");
  }
  return parsed;
}

/**
 * Compact binary encoding for MeshMediaChunk (zero base64 overhead on the wire):
 * transferIdLen(2B BE) + transferId(utf8) + chunkIndex(4B BE) + totalChunks(4B BE)
 * + chunkSha256(32B) + dataLen(4B BE) + data
 */
export function encodeMediaChunk(chunk: MeshMediaChunk): Uint8Array {
  const idBytes = TEXT_ENCODER.encode(chunk.transferId);
  const shaBytes = hexToBytes(chunk.chunkSha256Hex);
  if (shaBytes.length !== 32) {
    throw new Error("chunkSha256Hex must decode to 32 bytes");
  }
  const totalLen = 2 + idBytes.length + 4 + 4 + 32 + 4 + chunk.data.length;
  const out = new Uint8Array(totalLen);
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);

  let offset = 0;
  view.setUint16(offset, idBytes.length, false);
  offset += 2;
  out.set(idBytes, offset);
  offset += idBytes.length;
  view.setUint32(offset, chunk.chunkIndex >>> 0, false);
  offset += 4;
  view.setUint32(offset, chunk.totalChunks >>> 0, false);
  offset += 4;
  out.set(shaBytes, offset);
  offset += 32;
  view.setUint32(offset, chunk.data.length >>> 0, false);
  offset += 4;
  out.set(chunk.data, offset);

  return out;
}

export function decodeMediaChunk(bytes: Uint8Array): MeshMediaChunk {
  if (bytes.length < 2 + 4 + 4 + 32 + 4) {
    throw new Error("MeshMediaChunk truncated");
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = 0;
  const idLen = view.getUint16(offset, false);
  offset += 2;
  if (bytes.length < offset + idLen + 4 + 4 + 32 + 4) {
    throw new Error("MeshMediaChunk header truncated");
  }
  const transferId = TEXT_DECODER.decode(bytes.subarray(offset, offset + idLen));
  offset += idLen;
  const chunkIndex = view.getUint32(offset, false);
  offset += 4;
  const totalChunks = view.getUint32(offset, false);
  offset += 4;
  const chunkSha256Hex = bytesToHex(bytes.subarray(offset, offset + 32));
  offset += 32;
  const dataLen = view.getUint32(offset, false);
  offset += 4;
  if (bytes.length !== offset + dataLen) {
    throw new Error("MeshMediaChunk data length mismatch");
  }
  const data = bytes.slice(offset, offset + dataLen);
  return {
    transferId,
    chunkIndex,
    totalChunks,
    chunkSha256Hex,
    data,
  };
}

export function encodeMediaAck(ack: MeshMediaAck): Uint8Array {
  return TEXT_ENCODER.encode(JSON.stringify(ack));
}

export function decodeMediaAck(bytes: Uint8Array): MeshMediaAck {
  const parsed = JSON.parse(TEXT_DECODER.decode(bytes)) as MeshMediaAck;
  if (
    !parsed ||
    typeof parsed.transferId !== "string" ||
    typeof parsed.highestContiguousIndex !== "number" ||
    !Array.isArray(parsed.receivedIndices)
  ) {
    throw new Error("Malformed MeshMediaAck");
  }
  return parsed;
}

// --- Configurable Relay Media Cache (never evicts own direct transfers) ---

export interface RelayMediaCacheEntry {
  transferId: string;
  uri: string;
  bytes: number;
  isOwn: boolean;
  lastTouchedAt: number;
}

export class MeshRelayMediaCache {
  private readonly entries = new Map<string, RelayMediaCacheEntry>();
  private maxRelayBytes: number;
  private readonly fileIO: MeshFileIO;
  private clockSeq = 0;

  constructor(
    fileIO: MeshFileIO,
    maxRelayBytes: number = MESH_DEFAULT_RELAY_MEDIA_CAP_BYTES,
  ) {
    this.fileIO = fileIO;
    this.maxRelayBytes = maxRelayBytes;
  }

  setMaxRelayBytes(maxBytes: number): void {
    this.maxRelayBytes = Math.max(0, maxBytes);
  }

  getMaxRelayBytes(): number {
    return this.maxRelayBytes;
  }

  getRelayedBytesUsed(): number {
    let sum = 0;
    for (const entry of this.entries.values()) {
      if (!entry.isOwn) sum += entry.bytes;
    }
    return sum;
  }

  getEntry(transferId: string): RelayMediaCacheEntry | undefined {
    return this.entries.get(transferId);
  }

  listEntries(): RelayMediaCacheEntry[] {
    return Array.from(this.entries.values());
  }

  /**
   * Registers a file in the cache.
   * - Own direct transfers (isOwn = true) have NO size limit and are NEVER evicted.
   * - Relayed transfers (isOwn = false) obey maxRelayBytes (0 = unlimited) and
   *   evict oldest relayed entries first to make room.
   * Returns { accepted: true, evictedIds } or { accepted: false, evictedIds: [] }
   * when a single relayed file alone exceeds a non-zero maxRelayBytes cap.
   */
  async register(params: {
    transferId: string;
    uri: string;
    bytes: number;
    isOwn: boolean;
  }): Promise<{ accepted: boolean; evictedIds: string[] }> {
    const now = Date.now() * 1000 + ++this.clockSeq;
    const evictedIds: string[] = [];

    if (params.isOwn || this.maxRelayBytes === 0) {
      this.entries.set(params.transferId, { ...params, lastTouchedAt: now });
      return { accepted: true, evictedIds };
    }

    if (params.bytes > this.maxRelayBytes) {
      return { accepted: false, evictedIds };
    }

    // Evict oldest non-own relayed entries until enough room exists.
    while (this.getRelayedBytesUsed() + params.bytes > this.maxRelayBytes) {
      let oldest: RelayMediaCacheEntry | null = null;
      for (const entry of this.entries.values()) {
        if (entry.isOwn) continue;
        if (entry.transferId === params.transferId) continue;
        if (!oldest || entry.lastTouchedAt < oldest.lastTouchedAt) {
          oldest = entry;
        }
      }
      if (!oldest) break;
      this.entries.delete(oldest.transferId);
      evictedIds.push(oldest.transferId);
      if (await this.fileIO.exists(oldest.uri)) {
        await this.fileIO.deleteFile(oldest.uri);
      }
    }

    this.entries.set(params.transferId, { ...params, lastTouchedAt: now });
    return { accepted: true, evictedIds };
  }
}

// --- Outgoing & Incoming Resumable Streaming Transfer Manager ---

export interface OutgoingMediaTransfer {
  transferId: string;
  peerId: string;
  sourceUri: string;
  manifest: MeshMediaManifest;
  activeTransport: MeshTransportKind;
  transportHistory: MeshTransportKind[];
  ackedChunks: Set<number>;
  highestContiguousIndex: number;
  paused: boolean;
  completed: boolean;
}

export interface IncomingMediaTransfer {
  transferId: string;
  destUri: string;
  manifest: MeshMediaManifest;
  isOwn: boolean;
  receivedChunks: Set<number>;
  highestContiguousIndex: number;
  completed: boolean;
  verified: boolean;
}

export class MeshMediaTransferManager {
  private readonly fileIO: MeshFileIO;
  private readonly relayCache: MeshRelayMediaCache;
  private readonly outgoing = new Map<string, OutgoingMediaTransfer>();
  private readonly incoming = new Map<string, IncomingMediaTransfer>();

  constructor(
    fileIO: MeshFileIO,
    options?: { maxRelayMediaBytes?: number },
  ) {
    this.fileIO = fileIO;
    this.relayCache = new MeshRelayMediaCache(
      fileIO,
      options?.maxRelayMediaBytes ?? MESH_DEFAULT_RELAY_MEDIA_CAP_BYTES,
    );
  }

  getRelayCache(): MeshRelayMediaCache {
    return this.relayCache;
  }

  /**
   * Prepares an unlimited-size outgoing media transfer by streaming the file
   * in 64 KiB chunks to compute its whole-file SHA-256 without loading it into RAM.
   */
  async prepareOutgoingTransfer(params: {
    transferId: string;
    peerId: string;
    sourceUri: string;
    fileName: string;
    mimeType: string;
    initialTransport: MeshTransportKind;
    chunkSize?: number;
    isRelayed?: boolean;
  }): Promise<OutgoingMediaTransfer> {
    const chunkSize = params.chunkSize ?? MESH_MEDIA_DEFAULT_CHUNK_SIZE;
    const { sha256Hex, totalBytes } = await computeStreamedFileSha256Hex(
      this.fileIO,
      params.sourceUri,
      chunkSize,
    );
    const totalChunks = Math.max(1, Math.ceil(totalBytes / chunkSize));
    const manifest: MeshMediaManifest = {
      transferId: params.transferId,
      fileName: params.fileName,
      mimeType: params.mimeType,
      totalBytes,
      chunkSize,
      totalChunks,
      fileSha256Hex: sha256Hex,
      isRelayed: params.isRelayed ?? false,
    };

    await this.relayCache.register({
      transferId: params.transferId,
      uri: params.sourceUri,
      bytes: totalBytes,
      isOwn: !(params.isRelayed ?? false),
    });

    const state: OutgoingMediaTransfer = {
      transferId: params.transferId,
      peerId: params.peerId,
      sourceUri: params.sourceUri,
      manifest,
      activeTransport: params.initialTransport,
      transportHistory: [params.initialTransport],
      ackedChunks: new Set(),
      highestContiguousIndex: -1,
      paused: false,
      completed: false,
    };
    this.outgoing.set(params.transferId, state);
    return state;
  }

  getOutgoingTransfer(transferId: string): OutgoingMediaTransfer | undefined {
    return this.outgoing.get(transferId);
  }

  async readOutgoingChunk(transferId: string, chunkIndex: number): Promise<MeshMediaChunk> {
    const state = this.outgoing.get(transferId);
    if (!state) throw new Error("Unknown outgoing transfer: " + transferId);
    if (chunkIndex < 0 || chunkIndex >= state.manifest.totalChunks) {
      throw new Error("Chunk index out of bounds: " + String(chunkIndex));
    }
    const offset = chunkIndex * state.manifest.chunkSize;
    const length = Math.min(state.manifest.chunkSize, state.manifest.totalBytes - offset);
    const data =
      length > 0
        ? await this.fileIO.readChunk(state.sourceUri, offset, length)
        : new Uint8Array(0);
    const chunkSha256Hex = bytesToHex(fastSha256(data));
    return {
      transferId,
      chunkIndex,
      totalChunks: state.manifest.totalChunks,
      chunkSha256Hex,
      data,
    };
  }

  /** Returns the next unacked chunk index for sending/resuming, or null when done/paused. */
  getNextPendingChunkIndex(transferId: string): number | null {
    const state = this.outgoing.get(transferId);
    if (!state || state.paused || state.completed) return null;
    for (let i = state.highestContiguousIndex + 1; i < state.manifest.totalChunks; i++) {
      if (!state.ackedChunks.has(i)) return i;
    }
    return null;
  }

  applyIncomingAck(ack: MeshMediaAck): OutgoingMediaTransfer {
    const state = this.outgoing.get(ack.transferId);
    if (!state) throw new Error("Unknown outgoing transfer: " + ack.transferId);
    for (let i = 0; i <= ack.highestContiguousIndex; i++) {
      state.ackedChunks.add(i);
    }
    for (const idx of ack.receivedIndices) {
      if (idx >= 0 && idx < state.manifest.totalChunks) {
        state.ackedChunks.add(idx);
      }
    }
    while (state.ackedChunks.has(state.highestContiguousIndex + 1)) {
      state.highestContiguousIndex += 1;
    }
    if (ack.complete && ack.verified !== false) {
      state.completed = true;
    }
    return state;
  }

  pauseOutgoingTransfer(transferId: string): void {
    const state = this.outgoing.get(transferId);
    if (state) state.paused = true;
  }

  resumeOutgoingTransfer(transferId: string): void {
    const state = this.outgoing.get(transferId);
    if (state) state.paused = false;
  }

  /**
   * Seamlessly upgrades an active transfer to a faster transport mid-transfer
   * (e.g., BLE -> Classic BT after user accepts pairing popup, or -> LAN) without
   * losing any already-sent or ACKed chunks.
   */
  upgradeTransferTransport(
    transferId: string,
    newTransport: MeshTransportKind,
  ): OutgoingMediaTransfer {
    const state = this.outgoing.get(transferId);
    if (!state) throw new Error("Unknown outgoing transfer: " + transferId);
    if (state.activeTransport !== newTransport) {
      state.activeTransport = newTransport;
      state.transportHistory.push(newTransport);
    }
    return state;
  }

  // --- Incoming Side ---

  async beginIncomingTransfer(
    manifest: MeshMediaManifest,
    destUri: string,
    options?: { isOwn?: boolean },
  ): Promise<{ accepted: boolean; evictedIds: string[]; transfer?: IncomingMediaTransfer }> {
    const isOwn = options?.isOwn ?? !(manifest.isRelayed ?? false);
    const cacheResult = await this.relayCache.register({
      transferId: manifest.transferId,
      uri: destUri,
      bytes: manifest.totalBytes,
      isOwn,
    });
    if (!cacheResult.accepted) {
      return { accepted: false, evictedIds: cacheResult.evictedIds };
    }

    const existing = this.incoming.get(manifest.transferId);
    if (existing) {
      return { accepted: true, evictedIds: cacheResult.evictedIds, transfer: existing };
    }

    const transfer: IncomingMediaTransfer = {
      transferId: manifest.transferId,
      destUri,
      manifest,
      isOwn,
      receivedChunks: new Set(),
      highestContiguousIndex: -1,
      completed: false,
      verified: false,
    };
    this.incoming.set(manifest.transferId, transfer);
    return { accepted: true, evictedIds: cacheResult.evictedIds, transfer };
  }

  getIncomingTransfer(transferId: string): IncomingMediaTransfer | undefined {
    return this.incoming.get(transferId);
  }

  async receiveChunk(chunk: MeshMediaChunk): Promise<MeshMediaAck> {
    const state = this.incoming.get(chunk.transferId);
    if (!state) throw new Error("Unknown incoming transfer: " + chunk.transferId);
    if (chunk.chunkIndex < 0 || chunk.chunkIndex >= state.manifest.totalChunks) {
      throw new Error("Incoming chunk index out of bounds: " + String(chunk.chunkIndex));
    }

    const actualChunkHash = bytesToHex(fastSha256(chunk.data));
    if (actualChunkHash !== chunk.chunkSha256Hex) {
      throw new Error(
        "Chunk SHA-256 mismatch at index " + String(chunk.chunkIndex),
      );
    }

    const offset = chunk.chunkIndex * state.manifest.chunkSize;
    await this.fileIO.writeChunk(state.destUri, offset, chunk.data);
    state.receivedChunks.add(chunk.chunkIndex);

    while (state.receivedChunks.has(state.highestContiguousIndex + 1)) {
      state.highestContiguousIndex += 1;
    }

    if (state.receivedChunks.size === state.manifest.totalChunks) {
      const { sha256Hex } = await computeStreamedFileSha256Hex(
        this.fileIO,
        state.destUri,
        state.manifest.chunkSize,
      );
      state.completed = true;
      state.verified = sha256Hex === state.manifest.fileSha256Hex;
      return {
        transferId: state.transferId,
        highestContiguousIndex: state.highestContiguousIndex,
        receivedIndices: [],
        complete: true,
        verified: state.verified,
        error: state.verified ? undefined : "Whole-file SHA-256 verification failed",
      };
    }

    return this.buildAck(state.transferId);
  }

  buildAck(transferId: string): MeshMediaAck {
    const state = this.incoming.get(transferId);
    if (!state) throw new Error("Unknown incoming transfer: " + transferId);
    const sparse: number[] = [];
    for (const idx of state.receivedChunks) {
      if (idx > state.highestContiguousIndex) {
        sparse.push(idx);
      }
    }
    sparse.sort((a, b) => a - b);
    return {
      transferId,
      highestContiguousIndex: state.highestContiguousIndex,
      receivedIndices: sparse,
      complete: state.completed,
      verified: state.completed ? state.verified : undefined,
    };
  }
}
