/**
 * Phase 2 round 7: remove metadata from JPEG, PNG and WebP images, losslessly (no re-encode).
 *
 * - JPEG: keep only the image segments (SOF/DHT/DQT/DRI/SOS + scans), a JFIF APP0 without a
 *   thumbnail and the Adobe APP14 colour marker; drop EXIF/GPS, XMP, IPTC/Photoshop, MakerNotes,
 *   ICC profiles, MPF and comments, and everything after the end-of-image marker (for example
 *   the video appended to "motion photos").
 * - PNG: keep the image and basic colour chunks; drop text, time, eXIf, iCCP and unknown chunks.
 * - WebP: drop EXIF, XMP and ICCP chunks and clear their VP8X flags.
 *
 * ICC profiles are dropped entirely (D9 keeps only sRGB; an image without a profile is shown as
 * sRGB, so the result is the same). A JPEG whose EXIF says it is rotated is refused: turning the
 * pixels needs a re-encode, which this lossless path does not do (fail closed, never sent sideways
 * with the rotation tag removed). Note: the app has no image sending yet (photo/gallery sending is
 * outside Phase 2), so this is ready for when it lands and is exercised by tests.
 */
import { concatBytes, fourcc, latin1, setU32le, u16be, u32be, u32le } from "./bytes";
import { fail } from "./errors";

export type ImageFormat = "jpeg" | "png" | "webp";

export function sniffImage(b: Uint8Array): ImageFormat | null {
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "jpeg";
  if (b.length >= 8 && u32be(b, 0) === 0x89504e47 && u32be(b, 4) === 0x0d0a1a0a) return "png";
  if (b.length >= 12 && fourcc(b, 0) === "RIFF" && fourcc(b, 8) === "WEBP") return "webp";
  return null;
}

// ---------- JPEG ----------

export interface JpegSegment {
  marker: number;
  start: number;
  /** End of the segment including entropy-coded data after SOS. */
  end: number;
  /** Payload (after the 2-byte length) for marker segments. */
  dataStart: number;
  dataEnd: number;
}

export function parseJpeg(b: Uint8Array): { segments: JpegSegment[]; eoi: number; trailer: number } {
  if (sniffImage(b) !== "jpeg") fail("not a JPEG");
  const segments: JpegSegment[] = [];
  let pos = 2;
  for (;;) {
    if (pos >= b.length) fail("JPEG without end marker");
    if (b[pos] !== 0xff) fail("bad JPEG marker");
    while (b[pos] === 0xff && b[pos + 1] === 0xff) pos++;
    const marker = b[pos + 1];
    if (marker === undefined) fail("truncated JPEG");
    if (marker === 0xd9) return { segments, eoi: pos, trailer: pos + 2 };
    if ((marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) {
      segments.push({ marker, start: pos, end: pos + 2, dataStart: pos + 2, dataEnd: pos + 2 });
      pos += 2;
      continue;
    }
    if (pos + 4 > b.length) fail("truncated JPEG");
    const len = u16be(b, pos + 2);
    const segEnd = pos + 2 + len;
    if (len < 2 || segEnd > b.length) fail("bad JPEG segment length");
    let end = segEnd;
    if (marker === 0xda) {
      let i = segEnd;
      while (i < b.length - 1) {
        if (b[i] === 0xff) {
          const n = b[i + 1]!;
          if (n !== 0x00 && !(n >= 0xd0 && n <= 0xd7) && n !== 0xff) break;
        }
        i++;
      }
      if (i >= b.length - 1) fail("JPEG scan without end");
      end = i;
    }
    segments.push({ marker, start: pos, end, dataStart: pos + 4, dataEnd: segEnd });
    pos = end;
  }
}

const startsWith = (b: Uint8Array, at: number, s: string) =>
  at + s.length <= b.length && [...s].every((ch, i) => b[at + i] === ch.charCodeAt(0));

function isImageMarker(m: number): boolean {
  // SOF0..SOF15 (incl. DHT C4, JPG C8, DAC CC), DQT, DRI, SOS, DNL, RSTn, TEM.
  return (m >= 0xc0 && m <= 0xcf) || m === 0xdb || m === 0xdd || m === 0xda || m === 0xdc || (m >= 0xd0 && m <= 0xd7) || m === 0x01;
}

/** EXIF orientation (tag 0x0112 in IFD0) or null. */
export function exifOrientation(b: Uint8Array, seg: JpegSegment): number | null {
  const p = seg.dataStart;
  if (!startsWith(b, p, "Exif\0\0")) return null;
  const t = p + 6;
  const le = b[t] === 0x49;
  if (!le && b[t] !== 0x4d) return null;
  const r16 = (o: number) => (le ? b[o]! | (b[o + 1]! << 8) : u16be(b, o));
  const r32 = (o: number) => (le ? u32le(b, o) : u32be(b, o));
  const ifd = t + r32(t + 4);
  if (ifd + 2 > seg.dataEnd) return null;
  const n = r16(ifd);
  for (let i = 0; i < n; i++) {
    const e = ifd + 2 + i * 12;
    if (e + 12 > seg.dataEnd) return null;
    if (r16(e) === 0x0112) return r16(e + 8);
  }
  return null;
}

export function stripJpeg(b: Uint8Array): Uint8Array {
  const { segments } = parseJpeg(b);
  const parts: Uint8Array[] = [new Uint8Array([0xff, 0xd8])];
  for (const s of segments) {
    if (s.marker === 0xe1) {
      const o = exifOrientation(b, s);
      if (o !== null && o !== 1) fail("rotated JPEG needs re-encoding");
      continue;
    }
    if (s.marker === 0xe0) {
      if (!startsWith(b, s.dataStart, "JFIF\0") || s.dataEnd - s.dataStart < 14) continue;
      const jfif = new Uint8Array(18);
      jfif.set([0xff, 0xe0, 0x00, 0x10]);
      jfif.set(b.subarray(s.dataStart, s.dataStart + 12), 4);
      // thumbnail width/height = 0 (bytes 16, 17)
      parts.push(jfif);
      continue;
    }
    if (s.marker === 0xee) {
      if (startsWith(b, s.dataStart, "Adobe")) parts.push(b.subarray(s.start, s.end));
      continue;
    }
    if (isImageMarker(s.marker)) parts.push(b.subarray(s.start, s.end));
    // everything else (APP1..APP15 except Adobe, COM, unknown) is dropped
  }
  parts.push(new Uint8Array([0xff, 0xd9]));
  return concatBytes(parts);
}

export function auditJpeg(b: Uint8Array): string[] {
  const problems: string[] = [];
  let parsed;
  try {
    parsed = parseJpeg(b);
  } catch {
    return ["unreadable JPEG"];
  }
  if (parsed.trailer !== b.length) problems.push("bytes after end of image");
  for (const s of parsed.segments) {
    if (isImageMarker(s.marker)) continue;
    if (s.marker === 0xe0 && startsWith(b, s.dataStart, "JFIF\0") && s.dataEnd - s.dataStart === 14 && b[s.dataStart + 12] === 0 && b[s.dataStart + 13] === 0) continue;
    if (s.marker === 0xee && startsWith(b, s.dataStart, "Adobe")) continue;
    problems.push(`segment 0x${s.marker.toString(16)}`);
  }
  const headers = latin1(concatBytes(parsed.segments.filter((s) => s.marker !== 0xda).map((s) => b.subarray(s.start, s.end))));
  for (const m of ["Exif\0", "http://ns.adobe.com", "Photoshop 3.0", "ICC_PROFILE", "MPF\0"]) {
    if (headers.includes(m)) problems.push(`marker ${JSON.stringify(m)}`);
  }
  return [...new Set(problems)];
}

// ---------- PNG ----------

const PNG_KEEP = new Set(["IHDR", "PLTE", "IDAT", "IEND", "tRNS", "gAMA", "cHRM", "sRGB", "sBIT", "bKGD", "pHYs", "hIST", "acTL", "fcTL", "fdAT"]);

export function parsePng(b: Uint8Array): { chunks: { type: string; start: number; end: number }[]; end: number } {
  if (sniffImage(b) !== "png") fail("not a PNG");
  const chunks: { type: string; start: number; end: number }[] = [];
  let pos = 8;
  for (;;) {
    if (pos + 12 > b.length) fail("PNG without IEND");
    const len = u32be(b, pos);
    const type = fourcc(b, pos + 4);
    const end = pos + 12 + len;
    if (end > b.length) fail("bad PNG chunk");
    chunks.push({ type, start: pos, end });
    pos = end;
    if (type === "IEND") return { chunks, end };
  }
}

export function stripPng(b: Uint8Array): Uint8Array {
  const { chunks } = parsePng(b);
  return concatBytes([b.subarray(0, 8), ...chunks.filter((c) => PNG_KEEP.has(c.type)).map((c) => b.subarray(c.start, c.end))]);
}

export function auditPng(b: Uint8Array): string[] {
  let parsed;
  try {
    parsed = parsePng(b);
  } catch {
    return ["unreadable PNG"];
  }
  const problems = parsed.chunks.filter((c) => !PNG_KEEP.has(c.type)).map((c) => `chunk ${c.type}`);
  if (parsed.end !== b.length) problems.push("bytes after IEND");
  return problems;
}

// ---------- WebP ----------

const WEBP_KEEP = new Set(["VP8 ", "VP8L", "VP8X", "ALPH", "ANIM", "ANMF"]);

export function parseWebp(b: Uint8Array): { chunks: { type: string; start: number; end: number }[]; end: number } {
  if (sniffImage(b) !== "webp") fail("not a WebP");
  const riffEnd = 8 + u32le(b, 4);
  if (riffEnd > b.length) fail("bad RIFF size");
  const chunks: { type: string; start: number; end: number }[] = [];
  let pos = 12;
  while (pos < riffEnd) {
    if (pos + 8 > riffEnd) fail("bad WebP chunk");
    const len = u32le(b, pos + 4);
    const end = pos + 8 + len + (len & 1);
    if (end > riffEnd) fail("bad WebP chunk");
    chunks.push({ type: fourcc(b, pos), start: pos, end });
    pos = end;
  }
  return { chunks, end: riffEnd };
}

export function stripWebp(b: Uint8Array): Uint8Array {
  const { chunks } = parseWebp(b);
  const kept = chunks.filter((c) => WEBP_KEEP.has(c.type)).map((c) => {
    const bytes = b.slice(c.start, c.end);
    if (c.type === "VP8X" && bytes.length > 8) bytes[8] = bytes[8]! & ~(0x20 | 0x08 | 0x04);
    return bytes;
  });
  const body = concatBytes(kept);
  const head = new Uint8Array(12);
  head.set(b.subarray(0, 12));
  setU32le(head, 4, 4 + body.length);
  return concatBytes([head, body]);
}

export function auditWebp(b: Uint8Array): string[] {
  let parsed;
  try {
    parsed = parseWebp(b);
  } catch {
    return ["unreadable WebP"];
  }
  const problems = parsed.chunks.filter((c) => !WEBP_KEEP.has(c.type)).map((c) => `chunk ${c.type.trim()}`);
  const vp8x = parsed.chunks.find((c) => c.type === "VP8X");
  if (vp8x && (b[vp8x.start + 8]! & (0x20 | 0x08 | 0x04)) !== 0) problems.push("VP8X metadata flags");
  if (parsed.end !== b.length) problems.push("bytes after RIFF");
  return problems;
}

export function stripImage(b: Uint8Array): Uint8Array {
  switch (sniffImage(b)) {
    case "jpeg":
      return stripJpeg(b);
    case "png":
      return stripPng(b);
    case "webp":
      return stripWebp(b);
    default:
      return fail("unsupported image format");
  }
}

export function auditImage(b: Uint8Array): string[] {
  switch (sniffImage(b)) {
    case "jpeg":
      return auditJpeg(b);
    case "png":
      return auditPng(b);
    case "webp":
      return auditWebp(b);
    default:
      return ["unsupported image format"];
  }
}
