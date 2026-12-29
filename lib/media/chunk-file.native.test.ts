import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createTempBackupFile, backupDestinationIo, listSavedBackups, openBackupFile } from "@/lib/backup/backup-file-io";
import { generateMediaKey, generateNoncePrefix } from "@/lib/crypto/media-aead";
import { encryptPlaintextToPackedCipher } from "@/lib/media/media-at-rest";
import { MediaPlaybackVault } from "@/lib/media/media-playback-vault";
import { MemoryRandomAccessFile } from "@/lib/media/random-access-file";
import { auditMp4 } from "@/lib/media/sanitize/audit-mp4";
import { auditImage, stripImage } from "@/lib/media/sanitize/image";
import { METADATA_STRIP_FAILED_TEXT, MetadataStripError, sanitizeMedia } from "@/lib/media/sanitize";
import { createExpiryManifestStorage } from "@/lib/session/disappearing/expiry-reaper-manifest-fs.native";
import {
  File, Paths, cleanupDisk, diskBytes, diskPath, diskState, injectFailure, resetDisk, seedFile,
} from "@/lib/test/native-expo-fs";
import { buildJpeg, buildPng, containsPrivateMarkers, patternBytes } from "@/lib/test/media-fixtures";
import { nativeTransferRig } from "@/lib/test/native-media-transfer";
import { encodedBytes, makeVideo, sampleData, timingValues, uniqueMarker, unsupportedVideos, type VideoVariant } from "@/lib/test/native-video-fixtures";

import {
  createNativeVaultFileAccess, createOutputFile, createPlainOutputFile, openExistingFile,
} from "./chunk-file.native";

vi.mock("expo-file-system", async () => await import("@/lib/test/native-expo-fs"));
vi.mock("@/lib/media/chunk-file", async () => await import("@/lib/media/chunk-file.native"));
vi.mock("expo-document-picker", () => ({ getDocumentAsync: vi.fn() }));

const bytes = (b: Uint8Array) => Buffer.from(b);
const data = (n: number) => patternBytes(n, 1 + Math.floor(Math.random() * 10000));
const input = (b: Uint8Array, ext = "mp4") => seedFile(randomUUID() + "." + ext, b);

beforeEach(() => {
  resetDisk();
});

afterEach(async () => {
  // Let any un-awaited operation settle so a premature close is recorded.
  await new Promise<void>((resolve) => setImmediate(resolve));
  const state = diskState();
  try {
    expect(state.violations).toEqual([]);
    expect(state.openHandles).toEqual([]);
  } finally {
    cleanupDisk();
  }
});

describe("native random-access files with asynchronous Expo handles", () => {
  it("reads and writes at offsets and preallocates both output file types", async () => {
    const original = data(700);
    const uri = input(original);
    const f = await openExistingFile(uri);
    expect(f.size).toBe(original.length);
    expect(await f.read(123, 77)).toEqual(original.slice(123, 200));
    expect(await f.read(690, 50)).toEqual(original.slice(690));
    expect(await f.read(700, 5)).toEqual(new Uint8Array());

    const chunks = [data(31), data(64), data(9)];
    for (let i = 0; i < chunks.length; i++) await f.write(i * 100, chunks[i]!);
    const expected = original.slice();
    chunks.forEach((c, i) => expected.set(c, i * 100));
    expect(await f.read(0, original.length)).toEqual(expected);
    expect(bytes(diskBytes(uri))).toEqual(bytes(expected));
    await f.close();

    for (const create of [createOutputFile, createPlainOutputFile]) {
      const id = randomUUID();
      const out = await create(id, "bin", 513);
      expect(out.file.size).toBe(513);
      expect(diskBytes(out.uri)).toEqual(new Uint8Array(513));
      const content = data(513);
      await out.file.write(0, content.subarray(0, 256));
      await out.file.write(256, content.subarray(256));
      await out.file.close();
      expect(bytes(diskBytes(out.uri))).toEqual(bytes(content));

      const replacement = await create(id, "bin", 0);
      expect(replacement.uri).toBe(out.uri);
      expect(diskBytes(replacement.uri).length).toBe(0);
    }
    await expect(openExistingFile(new File(Paths.document, randomUUID()).uri)).rejects.toThrow("Media file is missing");
  });

  it("encrypts into and decrypts from the real vault, and writes temporary copies", async () => {
    const access = createNativeVaultFileAccess();
    const vault = new MediaPlaybackVault({ files: access });
    const plain = makeVideo().bytes;
    const attachmentId = randomUUID();
    const mediaKey = generateMediaKey();
    const noncePrefix = generateNoncePrefix();
    const chunkSize = 256;
    const chunkCount = Math.ceil(plain.length / chunkSize);
    const packed = encryptPlaintextToPackedCipher({
      key: mediaKey, noncePrefix, attachmentId, plainSize: plain.length, chunkSize, chunkCount, plaintext: plain,
    });
    const localUri = await vault.persistPackedCipher(attachmentId, packed);
    expect(bytes(diskBytes(localUri))).toEqual(bytes(packed));
    expect(bytes(diskBytes(localUri)).includes(bytes(plain.subarray(0, 32)))).toBe(false);
    const row = { attachmentId, localUri, mediaKey, noncePrefix, plainSizeBytes: plain.length, chunkSize, chunkCount };
    expect(bytes(await vault.readPlaintext(row))).toEqual(bytes(plain));
    expect(await access.listDurableFiles()).toEqual([localUri]);

    const shared = await vault.materializeForShare({ ...row, fileName: "clip.mp4", mimeType: "video/mp4" });
    expect(bytes(diskBytes(shared))).toEqual(bytes(plain));

    const source = input(plain);
    const legacy = await vault.migratePlaintextFile({
      ...row, localUri: source, messageId: randomUUID(), kind: "video", mimeType: "video/mp4",
      transferState: "available", uploadedChunks: [], downloadedChunks: [], createdAt: 1, updatedAt: 1,
    });
    expect(legacy).toBe(localUri);
    expect(fs.existsSync(diskPath(source))).toBe(false);
    expect(bytes(await vault.readPlaintext(row))).toEqual(bytes(plain));

    await access.deleteTmpForAttachment!(attachmentId);
    expect(await access.listTmpFiles()).toEqual([]);
  });

  const operations: { name: string; op: "read" | "write"; run: (uri: string) => Promise<unknown> }[] = [
    { name: "random read", op: "read", run: async (uri) => (await openExistingFile(uri)).read(1, 4) },
    { name: "random write", op: "write", run: async (uri) => (await openExistingFile(uri)).write(1, data(4)) },
    { name: "output preallocation", op: "write", run: () => createOutputFile(randomUUID(), "bin", 32) },
    { name: "plain output preallocation", op: "write", run: () => createPlainOutputFile(randomUUID(), "bin", 32) },
    { name: "vault read", op: "read", run: (uri) => createNativeVaultFileAccess().readFileBytes(uri) },
    {
      name: "vault write", op: "write",
      run: () => {
        const a = createNativeVaultFileAccess();
        return a.writeFileBytes(a.durableUri(randomUUID()), data(12));
      },
    },
    {
      name: "named temporary write", op: "write",
      run: () => createNativeVaultFileAccess().writeTmpNamedFile!(randomUUID(), "clip.mp4", data(12)),
    },
  ];

  for (const operation of operations) {
    it.each([false, true])("closes the handle after a failed " + operation.name + " (synchronous=%s)", async (synchronous) => {
      const uri = input(data(40));
      const error = injectFailure(operation.op, uniqueMarker("io"), { synchronous });
      await expect(operation.run(uri)).rejects.toBe(error);
      expect(diskState().handles).toHaveLength(1);
      expect(diskState().handles[0]!.closed).toBe(true);
      expect(diskState().pendingFailures).toBe(0);
    });
  }
});

describe("backup and expiry manifest files with asynchronous Expo handles", () => {
  it("writes sequential backup chunks before closing, reopens, and saves the backup", async () => {
    const name = uniqueMarker("backup");
    const backup = await createTempBackupFile(name);
    const parts = [data(33), data(1024), data(7)];
    try {
      for (const part of parts) {
        const before = fs.statSync(diskPath(backup.uri)).size;
        await backup.sink.write(part);
        expect(fs.statSync(diskPath(backup.uri)).size).toBe(before + part.length);
      }
    } finally {
      await backup.sink.close();
    }
    await backup.sink.close();
    const expected = Buffer.concat(parts);
    expect(bytes(diskBytes(backup.uri))).toEqual(expected);
    const reopened = await openBackupFile(backup.uri);
    expect(bytes(await reopened.read(0, reopened.size))).toEqual(expected);
    await reopened.close();

    const saved = await backupDestinationIo.saveLocal(backup.uri, name);
    expect(bytes(diskBytes(saved))).toEqual(expected);
    expect(fs.existsSync(diskPath(backup.uri))).toBe(false);
    expect((await listSavedBackups()).map((b) => b.uri)).toEqual([saved]);
  });

  it.each([false, true])("propagates a backup write failure and allows closing (synchronous=%s)", async (synchronous) => {
    const backup = await createTempBackupFile(uniqueMarker("backup"));
    const first = data(20);
    await backup.sink.write(first);
    const error = injectFailure("write", uniqueMarker("backup-error"), { synchronous });
    try {
      await expect(backup.sink.write(data(20))).rejects.toBe(error);
    } finally {
      await backup.sink.close();
    }
    expect(diskState().openHandles).toEqual([]);
    expect(bytes(diskBytes(backup.uri))).toEqual(bytes(first));
  });

  it("reads, replaces, and reads the expiry manifest", async () => {
    const storage = createExpiryManifestStorage(randomUUID() + ".json");
    expect(await storage.read()).toBeNull();
    const first = JSON.stringify({ entries: [uniqueMarker(), uniqueMarker()] });
    const second = JSON.stringify({ entries: [uniqueMarker()] });
    await storage.write(first);
    expect(await storage.read()).toBe(first);
    await storage.write(second);
    expect(await storage.read()).toBe(second);
    expect(fs.readFileSync(storage.path()!, "utf8")).toBe(second);
    const writes = diskState().operations.filter((o) => o.operation === "write");
    expect(writes.map((o) => o.length)).toEqual([
      Buffer.byteLength(first), Buffer.byteLength(first), Buffer.byteLength(second),
    ]);
  });

  it("closes the expiry manifest handle when reading fails", async () => {
    const storage = createExpiryManifestStorage(randomUUID() + ".json");
    const content = JSON.stringify({ id: uniqueMarker() });
    await storage.write(content);
    injectFailure("read", uniqueMarker("read-error"));
    expect(await storage.read()).toBeNull();
    expect(diskState().handles.every((h) => h.closed)).toBe(true);
    expect(await storage.read()).toBe(content);
  });

  it.each([0, 1])("closes expiry manifest handles when replacement write %i fails", async (skip) => {
    const name = randomUUID() + ".json";
    const storage = createExpiryManifestStorage(name);
    const first = JSON.stringify({ id: uniqueMarker() });
    await storage.write(first);
    injectFailure("write", uniqueMarker("write-error"), { skip });
    await storage.write(JSON.stringify({ id: uniqueMarker() }));
    expect(diskState().pendingFailures).toBe(0);
    expect(diskState().handles.every((h) => h.closed)).toBe(true);
    if (skip === 0) expect(await storage.read()).toBe(first);
    else expect(new File(Paths.document, name).exists).toBe(true);
  });
});

const variants: (VideoVariant & { name: string })[] = [
  { name: "H.264 moov-first", codec: "avc", moovFirst: true },
  { name: "H.264 moov-last", codec: "avc", moovFirst: false },
  { name: "H.264 64-bit mdat", codec: "avc", wideMdat: true },
  { name: "H.264 co64", codec: "avc", moovFirst: true, co64: true },
  { name: "HEVC moov-first", codec: "hevc", moovFirst: true },
  { name: "HEVC moov-last", codec: "hevc", moovFirst: false },
  { name: "HEVC 64-bit mdat and co64", codec: "hevc", wideMdat: true, co64: true },
];

function expectCleanVideo(clean: Uint8Array, fixture: ReturnType<typeof makeVideo>) {
  const text = bytes(clean).toString("latin1");
  for (const marker of fixture.markers) {
    expect(bytes(fixture.bytes).includes(bytes(Buffer.from(marker)))).toBe(true);
    expect(text.includes(marker)).toBe(false);
  }
  expect(timingValues(fixture.bytes)).toContain(fixture.privateDate);
  expect(timingValues(clean).every((v) => v === 0)).toBe(true);
}

describe.each([
  { name: "1:1", group: false },
  { name: "group", group: true },
])("native media sending — $name", ({ group }) => {
  it.each(variants)("uploads clean $name and keeps the encoded frames", async (variant) => {
    const vault = new MediaPlaybackVault({ files: createNativeVaultFileAccess() });
    const r = await nativeTransferRig({ group, vault });
    const fixture = makeVideo(variant);
    const uri = input(fixture.bytes);
    await r.send(uri);

    expect(r.signals).toHaveLength(1);
    expect(r.signals[0]!.target).toBe(r.conversationId);
    const clean = r.decrypt();
    expectCleanVideo(clean, fixture);
    expect(await auditMp4(new MemoryRandomAccessFile(clean))).toEqual([]);
    const baseline = await sanitizeMedia(new MemoryRandomAccessFile(encodedBytes(variant.codec ?? "avc")), "video/mp4");
    const baselineBytes = await baseline.read(0, baseline.size);
    expect(sampleData(clean).map((s) => bytes(s).toString("hex"))).toEqual(
      sampleData(baselineBytes).map((s) => bytes(s).toString("hex")),
    );
    expect(r.creates).toEqual([
      group ? { groupId: r.conversationId, sizeBytes: clean.length } : { recipientUserId: r.peerUserId, sizeBytes: clean.length },
    ]);
    expect(r.completed).toEqual([r.signals[0]!.payload.attachmentId]);
    const row = await r.attachments.get(r.signals[0]!.payload.attachmentId);
    expect(bytes(await vault.readPlaintext(row!))).toEqual(bytes(clean));
    expect(fs.existsSync(diskPath(uri))).toBe(false);
  });

  it("resumes an interrupted upload with deterministic encrypted and decrypted bytes", async () => {
    const r = await nativeTransferRig({ group });
    const fixture = makeVideo({ moovFirst: false, wideMdat: true, co64: true });
    const uri = input(fixture.bytes);
    r.interruptAt(1);
    await expect(r.send(uri)).rejects.toThrow("Interrupted upload");
    expect(r.signals).toEqual([]);
    const firstChunk = r.attempts.find((a) => a.index === 0)!.bytes;
    const interrupted = r.attempts.find((a) => a.index === 1)!.bytes;

    // Simulate a process restart: the previous process left the upload in progress.
    const row = [...r.attachments.rows.values()][0]!;
    await r.attachments.upsert({ ...row, transferState: "uploading" });
    await r.messages.updateStatus(row.messageId, "uploading");
    await r.media.resumeInterrupted();

    const resumed = r.attempts.filter((a) => a.index === 1).at(-1)!.bytes;
    expect(bytes(resumed)).toEqual(bytes(interrupted));
    expect(bytes(r.chunks.get(row.attachmentId)!.get(0)!)).toEqual(bytes(firstChunk));
    const clean = r.decrypt();
    expectCleanVideo(clean, fixture);
    expect(await auditMp4(new MemoryRandomAccessFile(clean))).toEqual([]);

    const open = await openExistingFile(uri);
    const a = await sanitizeMedia(open, "video/mp4");
    const b = await sanitizeMedia(open, "video/mp4");
    expect(bytes(await a.read(0, a.size))).toEqual(bytes(clean));
    expect(bytes(await b.read(0, b.size))).toEqual(bytes(clean));
  });

  it.each(["voice", "jpeg", "png"] as const)("sends sanitized %s", async (type) => {
    const vault = new MediaPlaybackVault({ files: createNativeVaultFileAccess() });
    const r = await nativeTransferRig({ group, vault });
    const seed = 1 + Math.floor(Math.random() * 10000);
    const voice = makeVideo({ codec: "audio" });
    const source = type === "voice" ? voice.bytes : type === "jpeg" ? buildJpeg({ dirty: true, seed }) : buildPng({ dirty: true });
    const uri = input(source, type === "voice" ? "m4a" : type);
    const mime = type === "voice" ? "audio/mp4" : type === "jpeg" ? "image/jpeg" : "image/png";
    await r.send(uri, type === "voice" ? "voice" : "image", mime);
    const clean = r.decrypt();
    expect(containsPrivateMarkers(clean)).toEqual([]);
    if (type === "voice") {
      expectCleanVideo(clean, voice);
      expect(await auditMp4(new MemoryRandomAccessFile(clean))).toEqual([]);
      expect(sampleData(clean).map((s) => bytes(s).toString("hex"))).toEqual(
        voice.originalSamples.map((s) => bytes(s).toString("hex")),
      );
    } else {
      expect(await auditImage(clean)).toEqual([]);
      expect(bytes(clean)).toEqual(bytes(stripImage(source)));
    }
  });

  const badNames = unsupportedVideos(makeVideo().bytes).map((v) => v.name);
  for (const name of badNames) {
    it("refuses " + name + " and uploads nothing", async () => {
      const vault = new MediaPlaybackVault({ files: createNativeVaultFileAccess() });
      const r = await nativeTransferRig({ group, vault });
      const bad = unsupportedVideos(makeVideo().bytes).find((v) => v.name === name)!;
      const uri = input(bad.bytes);
      const error = await r.send(uri, "video", bad.mimeType).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(MetadataStripError);
      expect((error as Error).message).toBe(METADATA_STRIP_FAILED_TEXT);
      expect(r.creates).toEqual([]);
      expect(r.attempts).toEqual([]);
      expect(r.signals).toEqual([]);
      expect(r.attachments.rows.size).toBe(0);
      expect(r.messages.messages.size).toBe(0);
      expect(fs.existsSync(diskPath(uri))).toBe(false);
    });
  }

  it.each([0, 3])("refuses a video when native read %i fails and uploads nothing", async (skip) => {
    const r = await nativeTransferRig({ group });
    const uri = input(makeVideo().bytes);
    const message = uniqueMarker("read-error");
    injectFailure("read", message, { skip, uri });
    await expect(r.send(uri)).rejects.toThrow(METADATA_STRIP_FAILED_TEXT);
    expect(diskState().pendingFailures).toBe(0);
    expect(r.creates).toEqual([]);
    expect(r.attempts).toEqual([]);
    expect(r.signals).toEqual([]);
  });
});
