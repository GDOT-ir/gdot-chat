/**
 * GC-15: what the app does with a picked item before sending — photos are re-encoded (upright,
 * ≤ 2048 px, JPEG) with a small preview and the picker's copy deleted; files get a dry-run
 * clean that decides on the warning; size caps; names kept (photo extension → .jpg).
 */
import { describe, expect, it, vi } from "vitest";

import type { PickedAttachment } from "@/lib/media/attachment-pickers";
import type { ImageProcessor } from "@/lib/media/image-processor";
import {
  ATTACHMENT_MAX_BYTES,
  ATTACHMENT_TOO_LARGE_TEXT,
  FILE_IMAGE_MAX_EDGE,
  FILE_IMAGE_QUALITY,
  IMAGE_MAX_EDGE,
  jpegName,
  prepareAttachment,
} from "@/lib/media/prepare-attachment";
import { MetadataStripError, sanitizeFile } from "@/lib/media/sanitize";
import { auditImage, isRotatedJpeg, stripImage } from "@/lib/media/sanitize/image";
import { MemoryRandomAccessFile } from "@/lib/media/random-access-file";
import { MAX_THUMBNAIL_BYTES } from "@/lib/protocol/payload";
import { buildJpeg, buildPdf, patternBytes } from "@/lib/test/media-fixtures";

function rig(files: Record<string, Uint8Array> = {}, images?: Partial<ImageProcessor>) {
  const deleted: string[] = [];
  const reencoded: { uri: string; maxEdge: number }[] = [];
  const processor: ImageProcessor = {
    reencode: vi.fn(async (uri: string, maxEdge: number) => {
      reencoded.push({ uri, maxEdge });
      return { uri: `file:///cache/clean-${crypto.randomUUID()}.jpg`, width: 2048, height: 1536 };
    }),
    thumbnail: vi.fn(async () => patternBytes(800, 1)),
    ...images,
  };
  return {
    deleted,
    reencoded,
    processor,
    deps: {
      images: processor,
      open: async (uri: string) => {
        const b = files[uri];
        if (!b) throw new Error(`missing ${uri}`);
        return new MemoryRandomAccessFile(new Uint8Array(b));
      },
      deleteFile: async (uri: string) => void deleted.push(uri),
    },
  };
}

const picked = (over: Partial<PickedAttachment>): PickedAttachment => ({
  source: "gallery",
  type: "image",
  uri: `file:///cache/ImagePicker/${crypto.randomUUID()}`,
  name: "IMG_0042.HEIC",
  mimeType: "image/heic",
  ...over,
});

describe("prepareAttachment", () => {
  it("photo: re-encoded at ≤ 2048 px, preview from the clean copy, original deleted, name → .jpg", async () => {
    const r = rig();
    const p = picked({});
    const out = await prepareAttachment(p, r.deps);
    expect(out.status).toBe("ready");
    if (out.status !== "ready") return;
    expect(r.reencoded).toEqual([{ uri: p.uri, maxEdge: IMAGE_MAX_EDGE }]);
    expect(r.deleted).toEqual([p.uri]);
    expect(out.input).toMatchObject({ kind: "image", mimeType: "image/jpeg", fileName: "IMG_0042.jpg", width: 2048, height: 1536 });
    expect(out.input.uri).not.toBe(p.uri);
    expect((r.processor.thumbnail as ReturnType<typeof vi.fn>).mock.calls[0]![0]).toBe(out.input.uri);
    expect(out.input.thumbnail?.byteLength).toBe(800);
  });

  it("photo: a too-big preview is retried smaller, then left out", async () => {
    const thumbs = [patternBytes(MAX_THUMBNAIL_BYTES + 10, 2), patternBytes(5_000, 3)];
    const r = rig({}, { thumbnail: vi.fn(async () => thumbs.shift() ?? null) });
    const out = await prepareAttachment(picked({}), r.deps);
    expect(out.status === "ready" && out.input.thumbnail?.byteLength).toBe(5_000);
    const none = rig({}, { thumbnail: vi.fn(async () => patternBytes(MAX_THUMBNAIL_BYTES + 1, 4)) });
    const out2 = await prepareAttachment(picked({}), none.deps);
    expect(out2.status === "ready" && out2.input.thumbnail).toBeUndefined();
  });

  it("photo: the picker copy is deleted even when re-encoding fails", async () => {
    const r = rig({}, { reencode: vi.fn(async () => Promise.reject(new Error("decode failed"))) });
    const p = picked({});
    await expect(prepareAttachment(p, r.deps)).rejects.toThrow("decode failed");
    expect(r.deleted).toEqual([p.uri]);
  });

  it("video: sent as video with its name; too large → refused and deleted", async () => {
    const uri = `file:///cache/${crypto.randomUUID()}.mov`;
    const r = rig({ [uri]: patternBytes(100, 5) });
    const out = await prepareAttachment(picked({ uri, type: "video", name: "clip.MOV", mimeType: "video/quicktime", durationMs: 3000 }), r.deps);
    expect(out).toMatchObject({ status: "ready", input: { kind: "video", mimeType: "video/quicktime", fileName: "clip.MOV", durationMs: 3000 } });
    const big = rig();
    const out2 = await prepareAttachment(picked({ uri, type: "video", size: ATTACHMENT_MAX_BYTES + 1 }), big.deps);
    expect(out2).toEqual({ status: "rejected", message: ATTACHMENT_TOO_LARGE_TEXT });
    expect(big.deleted).toEqual([uri]);
  });

  it("file: cleanable → ready; uncleanable → needs confirmation (with the reason); empty → rejected", async () => {
    const pdfUri = `file:///cache/${crypto.randomUUID()}.pdf`;
    const binUri = `file:///cache/${crypto.randomUUID()}.bin`;
    const emptyUri = `file:///cache/${crypto.randomUUID()}.txt`;
    const r = rig({ [pdfUri]: buildPdf({ dirty: true }), [binUri]: patternBytes(500, 6), [emptyUri]: new Uint8Array() });
    const ok = await prepareAttachment(picked({ source: "file", type: "file", uri: pdfUri, name: "dir/../Report.pdf", mimeType: "application/pdf" }), r.deps);
    expect(ok).toMatchObject({ status: "ready", input: { kind: "file", fileName: "Report.pdf" }, inspection: { cleanable: true, kind: "pdf" } });
    const warn = await prepareAttachment(picked({ source: "file", type: "file", uri: binUri, name: "data.bin", mimeType: "" }), r.deps);
    expect(warn).toMatchObject({ status: "needs_confirmation", input: { kind: "file", fileName: "data.bin", mimeType: "application/octet-stream" } });
    const empty = await prepareAttachment(picked({ source: "file", type: "file", uri: emptyUri, name: "e.txt", mimeType: "text/plain" }), r.deps);
    expect(empty.status).toBe("rejected");
    expect(r.deleted).toEqual([emptyUri]);
  });

  it("file: rotated JPEG (orientation 6 or 8) is re-encoded at full resolution, original deleted, and passes audit", async () => {
    for (const orientation of [6, 8] as const) {
      const origUri = `file:///cache/${crypto.randomUUID()}.jpg`;
      const reencodedUri = `file:///cache/reencoded-${crypto.randomUUID()}.jpg`;
      const rotated = buildJpeg({ dirty: true, orientation, seed: orientation });
      const upright = buildJpeg({ dirty: false, orientation: 1, seed: orientation + 10 });
      expect(isRotatedJpeg(rotated)).toBe(true);
      expect(isRotatedJpeg(upright)).toBe(false);

      const files: Record<string, Uint8Array> = { [origUri]: rotated, [reencodedUri]: upright };
      const calls: { uri: string; maxEdge: number; quality: number }[] = [];
      const r = rig(files, {
        reencode: vi.fn(async (uri: string, maxEdge: number, quality: number) => {
          calls.push({ uri, maxEdge, quality });
          return { uri: reencodedUri, width: 4032, height: 3024 };
        }),
      });

      const out = await prepareAttachment(
        picked({ source: "file", type: "file", uri: origUri, name: "IMG_99.JPG", mimeType: "image/jpeg" }),
        r.deps,
      );
      expect(out.status).toBe("ready");
      if (out.status !== "ready") return;
      expect(calls).toEqual([{ uri: origUri, maxEdge: FILE_IMAGE_MAX_EDGE, quality: FILE_IMAGE_QUALITY }]);
      expect(r.deleted).toEqual([origUri]);
      expect(out.input).toMatchObject({ kind: "file", uri: reencodedUri, mimeType: "image/jpeg", fileName: "IMG_99.JPG" });
      expect(out.inspection).toEqual({ cleanable: true, kind: "image" });
      expect(auditImage(stripImage(files[reencodedUri]!))).toEqual([]);
    }
  });

  it("file: non-rotated JPEG (orientation 1 or absent) stays lossless without calling reencode", async () => {
    const uri1 = `file:///cache/${crypto.randomUUID()}.jpg`;
    const uriNone = `file:///cache/${crypto.randomUUID()}.jpg`;
    const files: Record<string, Uint8Array> = {
      [uri1]: buildJpeg({ dirty: true, orientation: 1, seed: 31 }),
      [uriNone]: buildJpeg({ dirty: false, seed: 32 }),
    };
    const r = rig(files);
    for (const uri of [uri1, uriNone]) {
      const out = await prepareAttachment(
        picked({ source: "file", type: "file", uri, name: "photo.jpg", mimeType: "image/jpeg" }),
        r.deps,
      );
      expect(out).toMatchObject({ status: "ready", input: { kind: "file", uri }, inspection: { cleanable: true, kind: "image" } });
    }
    expect(r.reencoded).toEqual([]);
    expect(r.deleted).toEqual([]);
  });

  it("rotated JPEG fails closed in stripImage() and sanitizeFile(..., allowUnchecked=true) never leaks EXIF/GPS", async () => {
    const rotated = buildJpeg({ dirty: true, orientation: 6, seed: 44 });
    expect(() => stripImage(rotated)).toThrow(MetadataStripError);
    await expect(
      sanitizeFile(new MemoryRandomAccessFile(new Uint8Array(rotated)), "image/jpeg", true),
    ).rejects.toThrow(MetadataStripError);
  });

  it("jpegName keeps the name and swaps the extension", () => {
    expect(jpegName("IMG_1.HEIC")).toBe("IMG_1.jpg");
    expect(jpegName("holiday photo")).toBe("holiday photo.jpg");
    expect(jpegName("../.hidden.png")).toBe("hidden.jpg");
    expect(jpegName("")).toBe("photo.jpg");
  });
});
