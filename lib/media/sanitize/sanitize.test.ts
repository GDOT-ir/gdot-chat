/**
 * Phase 2 round 7 unit: metadata stripping and the independent audit (fail closed).
 * Every file is built in the test (lib/test/media-fixtures); no real photos or personal data.
 */
import { describe, expect, it } from "vitest";

import { MemoryRandomAccessFile } from "@/lib/media/random-access-file";
import {
  buildJpeg,
  buildMp4,
  buildPng,
  buildWebp,
  cleanRecording,
  containsPrivateMarkers,
  dirtyRecording,
  patternBytes,
} from "@/lib/test/media-fixtures";

import { auditMp4 } from "./audit-mp4";
import { auditImage, stripImage } from "./image";
import { METADATA_STRIP_FAILED_TEXT, MetadataStripError, openSanitized, sanitizeMedia } from "./index";
import { chunkOffsets, findChild, handlerType, parseBoxes, walkTopLevel } from "./mp4";
import { readAll } from "./segmented-file";

const file = (b: Uint8Array) => new MemoryRandomAccessFile(new Uint8Array(b));
const seed = () => 1 + Math.floor(Math.random() * 1000);

async function sanitizeBytes(b: Uint8Array, mime: string): Promise<Uint8Array> {
  const out = await sanitizeMedia(file(b), mime);
  // Read in odd-sized pieces to exercise the segmented view across boundaries.
  const parts: number[] = [];
  for (let o = 0; o < out.size; o += 37) parts.push(...(await out.read(o, Math.min(37, out.size - o))));
  return new Uint8Array(parts);
}

/** Sample bytes of every audio/video track, read through the (possibly relocated) chunk offsets. */
async function trackSamples(b: Uint8Array): Promise<Record<string, string[]>> {
  const { boxes } = await walkTopLevel(file(b));
  const moovTop = boxes.find((x) => x.type === "moov")!;
  const buf = b.subarray(moovTop.start, moovTop.start + moovTop.size);
  const [moov] = parseBoxes(buf, 0, buf.length);
  const out: Record<string, string[]> = {};
  for (const t of moov!.children!.filter((c) => c.type === "trak")) {
    const h = handlerType(buf, t)!;
    const stbl = findChild(t, "mdia", "minf", "stbl")!;
    const { offsets } = chunkOffsets(buf, stbl);
    const stsz = findChild(stbl, "stsz")!;
    const p = stsz.start + stsz.header;
    out[h] = offsets.map((o, i) => {
      const size = new DataView(buf.buffer, buf.byteOffset + p + 12 + i * 4, 4).getUint32(0);
      return Buffer.from(b.subarray(o, o + size)).toString("hex");
    });
  }
  return out;
}

describe("MP4 / M4A (voice and video notes)", () => {
  for (const kind of ["voice", "video"] as const) {
    for (const moovFirst of [false, true]) {
      it(`${kind}, moov ${moovFirst ? "first" : "last"}: location, device, dates, XMP, location track and trailer are removed; audio/video samples intact`, async () => {
        const s = seed();
        const dirty = dirtyRecording({ kind, moovFirst, seed: s });
        expect(containsPrivateMarkers(dirty).length).toBeGreaterThan(3);
        expect(await auditMp4(file(dirty))).not.toEqual([]);

        const clean = await sanitizeBytes(dirty, kind === "voice" ? "audio/mp4" : "video/mp4");
        expect(containsPrivateMarkers(clean)).toEqual([]);
        expect(await auditMp4(file(clean))).toEqual([]);
        const before = await trackSamples(dirty);
        const after = await trackSamples(clean);
        expect(Object.keys(after).sort()).toEqual(kind === "video" ? ["soun", "vide"] : ["soun"]);
        expect(after.soun).toEqual(before.soun);
        if (kind === "video") expect(after.vide).toEqual(before.vide);
        expect(clean.length).toBeLessThan(dirty.length);
      });
    }
  }

  it("64-bit chunk offsets (co64) are relocated too", async () => {
    const dirty = dirtyRecording({ kind: "video", moovFirst: true, co64: true, seed: seed() });
    const clean = await sanitizeBytes(dirty, "video/mp4");
    expect(await auditMp4(file(clean))).toEqual([]);
    expect((await trackSamples(clean)).vide).toEqual((await trackSamples(dirty)).vide);
  });

  it("a clean recording passes through byte-for-byte (deterministic, so a resumed upload re-reads the same bytes)", async () => {
    for (const kind of ["voice", "video"] as const) {
      const clean = cleanRecording({ kind, seed: seed() });
      expect(await auditMp4(file(clean))).toEqual([]);
      expect(Buffer.from(await sanitizeBytes(clean, kind === "voice" ? "audio/mp4" : "video/mp4")).equals(Buffer.from(clean))).toBe(true);
    }
    const dirty = dirtyRecording({ seed: seed() });
    const a = await sanitizeBytes(dirty, "audio/mp4");
    const b = await sanitizeBytes(dirty, "audio/mp4");
    expect(Buffer.from(a).equals(Buffer.from(b))).toBe(true);
    expect(Buffer.from(await sanitizeBytes(a, "audio/mp4")).equals(Buffer.from(a))).toBe(true);
  });

  it("fails closed on what it cannot handle: not MP4, fragmented, unknown top-level box, wrong type, empty, no A/V track", async () => {
    const cases: [Uint8Array, string][] = [
      [patternBytes(500, seed()), "audio/mp4"],
      [new Uint8Array(0), "audio/mp4"],
      [cleanRecording({ seed: seed() }), "text/plain"],
      [buildMp4({ tracks: [{ handler: "meta", samples: [patternBytes(10)] }] }), "audio/mp4"],
    ];
    const fragmented = cleanRecording({ seed: seed() });
    const withMoof = new Uint8Array([...fragmented, 0, 0, 0, 16, ...new TextEncoder().encode("moof"), ...patternBytes(8)]);
    cases.push([withMoof, "video/mp4"]);
    for (const [bytes, mime] of cases) {
      const err = await sanitizeMedia(file(bytes), mime).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(MetadataStripError);
      expect((err as Error).message).toBe(METADATA_STRIP_FAILED_TEXT);
    }
  });

  it("openSanitized closes the source when it refuses", async () => {
    let closed = false;
    const src = file(patternBytes(100, seed()));
    src.close = async () => void (closed = true);
    await expect(openSanitized(async () => src, "audio/mp4")).rejects.toBeInstanceOf(MetadataStripError);
    expect(closed).toBe(true);
  });

  it("the audit catches each kind of leftover on its own", async () => {
    const base = cleanRecording({ seed: seed() });
    expect(await auditMp4(file(new Uint8Array([...base, ...new TextEncoder().encode("junk")])))).toContain("bytes after the last box");
    const dated = buildMp4({ tracks: [{ handler: "soun", samples: [patternBytes(10)] }], dirty: true });
    const problems = await auditMp4(file(dated));
    for (const p of ["box udta", "box meta", "box uuid", "mvhd has a date", "top-level free"]) expect(problems).toContain(p);
  });
});

describe("Images (JPEG / PNG / WebP)", () => {
  it("JPEG: EXIF GPS, make/model, XMP, IPTC, ICC, MPF, MakerNote, comment, thumbnail and motion-photo trailer are removed", async () => {
    const dirty = buildJpeg({ dirty: true, trailer: true, seed: seed() });
    expect(auditImage(dirty).length).toBeGreaterThan(3);
    const clean = await sanitizeBytes(dirty, "image/jpeg");
    expect(containsPrivateMarkers(clean)).toEqual([]);
    expect(auditImage(clean)).toEqual([]);
    // image data (frame header, tables, scan) is kept exactly
    const plain = buildJpeg({ seed: 5 });
    expect(Buffer.from(stripImage(buildJpeg({ dirty: true, seed: 5 }))).equals(Buffer.from(stripImage(plain)))).toBe(true);
  });

  it("JPEG rotated by EXIF is refused (needs re-encoding); orientation 1 is fine", async () => {
    await expect(sanitizeMedia(file(buildJpeg({ orientation: 6, seed: seed() })), "image/jpeg")).rejects.toBeInstanceOf(MetadataStripError);
    const ok = await sanitizeBytes(buildJpeg({ orientation: 1, seed: seed() }), "image/jpeg");
    expect(auditImage(ok)).toEqual([]);
  });

  it("PNG: text, XMP, time, eXIf and ICC chunks and trailing bytes are removed", async () => {
    const clean = await sanitizeBytes(buildPng({ dirty: true, trailer: true }), "image/png");
    expect(containsPrivateMarkers(clean)).toEqual([]);
    expect(auditImage(clean)).toEqual([]);
    expect(Buffer.from(clean).equals(Buffer.from(buildPng()))).toBe(true);
  });

  it("WebP: EXIF, XMP and ICCP chunks and their flags are removed", async () => {
    const dirty = buildWebp({ dirty: true });
    expect(auditImage(dirty)).not.toEqual([]);
    const clean = await sanitizeBytes(dirty, "image/webp");
    expect(containsPrivateMarkers(clean)).toEqual([]);
    expect(auditImage(clean)).toEqual([]);
    expect(Buffer.from(clean).equals(Buffer.from(buildWebp()))).toBe(true);
  });

  it("an image sent with a non-image type is refused", async () => {
    await expect(sanitizeMedia(file(buildPng()), "audio/mp4")).rejects.toBeInstanceOf(MetadataStripError);
  });

  it("readAll refuses files over the limit", async () => {
    await expect(readAll(file(patternBytes(10)), 5)).rejects.toBeInstanceOf(RangeError);
  });
});
