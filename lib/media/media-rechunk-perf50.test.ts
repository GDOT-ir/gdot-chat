/**
 * PERF-50: Streaming rolling-buffer re-chunking in reencryptChunksWithFreshKey.
 * Verifies exact plaintext round-trip across uneven chunk geometries, empty files,
 * fresh key/nonce uniqueness, and that plaintextSize is never allocated in full.
 */
import { describe, expect, it, vi } from "vitest";
import { decryptChunk, encryptChunk, generateMediaKey, generateNoncePrefix, plainChunkLength } from "@/lib/crypto/media-aead";
import { reencryptChunksWithFreshKey } from "@/lib/media/transfer/chunks-and-crypto";

function encryptAll(opts: {
  plaintext: Uint8Array;
  attachmentId: string;
  key: Uint8Array;
  noncePrefix: Uint8Array;
  chunkSize: number;
}): Uint8Array[] {
  const chunkCount = Math.max(1, Math.ceil(opts.plaintext.byteLength / opts.chunkSize));
  const chunks: Uint8Array[] = [];
  for (let i = 0; i < chunkCount; i++) {
    const start = i * opts.chunkSize;
    const len = plainChunkLength(opts.plaintext.byteLength, opts.chunkSize, i, chunkCount);
    chunks.push(
      encryptChunk({
        key: opts.key,
        noncePrefix: opts.noncePrefix,
        attachmentId: opts.attachmentId,
        chunkIndex: i,
        chunkCount,
        plaintextSize: opts.plaintext.byteLength,
        plaintext: opts.plaintext.subarray(start, start + len),
      }),
    );
  }
  return chunks;
}

function decryptAll(opts: {
  chunks: readonly Uint8Array[];
  attachmentId: string;
  key: Uint8Array;
  noncePrefix: Uint8Array;
  plaintextSize: number;
}): Uint8Array {
  const out = new Uint8Array(opts.plaintextSize);
  let pos = 0;
  for (let i = 0; i < opts.chunks.length; i++) {
    const plain = decryptChunk({
      key: opts.key,
      noncePrefix: opts.noncePrefix,
      attachmentId: opts.attachmentId,
      chunkIndex: i,
      chunkCount: opts.chunks.length,
      plaintextSize: opts.plaintextSize,
      ciphertext: opts.chunks[i]!,
    });
    out.set(plain, pos);
    pos += plain.byteLength;
  }
  expect(pos).toBe(opts.plaintextSize);
  return out;
}

describe("PERF-50: streaming rolling-buffer reencryptChunksWithFreshKey", () => {
  it.each([
    { name: "3x30B -> 2x45B", size: 90, oldChunkSize: 30, newChunkSize: 45 },
    { name: "2x64B -> 3x43B", size: 128, oldChunkSize: 64, newChunkSize: 43 },
    { name: "1x100B -> 4x25B", size: 100, oldChunkSize: 100, newChunkSize: 25 },
    { name: "4x25B -> 1x100B", size: 100, oldChunkSize: 25, newChunkSize: 100 },
    { name: "exact match fast path", size: 100, oldChunkSize: 32, newChunkSize: 32 },
    { name: "empty 0B file (different chunkSize)", size: 0, oldChunkSize: 32, newChunkSize: 64 },
  ])("round-trips $name cleanly with fresh key and noncePrefix", ({ size, oldChunkSize, newChunkSize }) => {
    const plaintext = new Uint8Array(size);
    for (let i = 0; i < size; i++) plaintext[i] = (i * 37 + 13) & 0xff;
    const oldKey = generateMediaKey();
    const oldNoncePrefix = generateNoncePrefix();
    const newKey = generateMediaKey();
    const newNoncePrefix = generateNoncePrefix();
    const oldChunkCount = Math.max(1, Math.ceil(size / oldChunkSize));
    const newChunkCount = Math.max(1, Math.ceil(size / newChunkSize));

    const oldChunks = encryptAll({ plaintext, attachmentId: "att-old", key: oldKey, noncePrefix: oldNoncePrefix, chunkSize: oldChunkSize });
    const newChunks = reencryptChunksWithFreshKey({
      oldChunks,
      oldAttachmentId: "att-old",
      oldKey,
      oldNoncePrefix,
      oldChunkCount,
      oldChunkSize,
      plaintextSize: size,
      newAttachmentId: "att-new",
      newKey,
      newNoncePrefix,
      newChunkCount,
      newChunkSize,
    });

    expect(newChunks).toHaveLength(newChunkCount);
    const roundTripped = decryptAll({ chunks: newChunks, attachmentId: "att-new", key: newKey, noncePrefix: newNoncePrefix, plaintextSize: size });
    expect(roundTripped).toEqual(plaintext);
  });

  it("never allocates a buffer of size plaintextSize during re-chunking", () => {
    const size = 4096;
    const oldChunkSize = 256;
    const newChunkSize = 300;
    const plaintext = new Uint8Array(size).fill(0x5a);
    const oldKey = generateMediaKey();
    const oldNoncePrefix = generateNoncePrefix();
    const newKey = generateMediaKey();
    const newNoncePrefix = generateNoncePrefix();
    const oldChunkCount = Math.ceil(size / oldChunkSize);
    const newChunkCount = Math.ceil(size / newChunkSize);
    const oldChunks = encryptAll({ plaintext, attachmentId: "att-old-mem", key: oldKey, noncePrefix: oldNoncePrefix, chunkSize: oldChunkSize });

    const OrigUint8Array = globalThis.Uint8Array;
    let maxAlloc = 0;
    const SpyUint8Array = new Proxy(OrigUint8Array, {
      construct(target, args, newTarget) {
        if (typeof args[0] === "number" && args[0] > maxAlloc) maxAlloc = args[0];
        return Reflect.construct(target, args, newTarget);
      },
    });
    vi.stubGlobal("Uint8Array", SpyUint8Array);
    try {
      const out = reencryptChunksWithFreshKey({
        oldChunks,
        oldAttachmentId: "att-old-mem",
        oldKey,
        oldNoncePrefix,
        oldChunkCount,
        oldChunkSize,
        plaintextSize: size,
        newAttachmentId: "att-new-mem",
        newKey,
        newNoncePrefix,
        newChunkCount,
        newChunkSize,
      });
      expect(out).toHaveLength(newChunkCount);
    } finally {
      vi.unstubAllGlobals();
    }
    expect(maxAlloc).toBeLessThan(size);
  });
});
