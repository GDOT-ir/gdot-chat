/**
 * Phase 2 round 7: remove metadata from JPEG, PNG and WebP images, losslessly (no re-encode).
 *
 * - JPEG: keep only the image segments (SOF/DHT/DQT/DRI/SOS + scans), a JFIF APP0 without a
 *   thumbnail and the Adobe APP14 colour marker; drop EXIF/GPS, XMP, IPTC/Photoshop, MakerNotes,
 *   the sender's ICC profile, MPF and comments, and everything after the end-of-image marker (for
 *   example the video appended to "motion photos").
 * - PNG: keep the image and basic colour chunks; drop text, time, eXIf, the sender's iCCP/cICP and
 *   unknown chunks.
 * - WebP: drop EXIF, XMP and the sender's ICCP chunk and clear their VP8X flags.
 *
 * Colour (P2-04, Option 3): the sender's ICC bytes never survive. The incoming profile (JPEG APP2
 * ICC_PROFILE, reassembled from all its pieces; PNG iCCP, inflated with a size cap, or PNG cICP;
 * WebP ICCP) is only classified by its primaries (see ./icc). A Display P3 image gets ONE canonical,
 * vendor-neutral Display P3 profile of our own (CANONICAL_DISPLAY_P3_ICC: no device, vendor,
 * copyright holder or timestamp), so modern phone photos keep their colours. An sRGB profile, an
 * unknown/other profile or a malformed, oversized or zip-bomb profile is dropped (untagged = sRGB).
 * Photos in other wide-gamut spaces (Adobe RGB, ProPhoto, BT.2020...) are converted to sRGB pixels
 * natively when they are re-encoded (patches/expo-image-manipulator+58.0.16.patch). The audit only
 * accepts an ICC profile that equals the canonical one byte-for-byte (PNG: the exact canonical
 * iCCP chunk data, never together with sRGB/cICP).
 *
 * A JPEG whose EXIF says it is rotated is refused: turning the pixels needs a re-encode, which
 * this lossless path does not do (fail closed, never sent sideways with the rotation tag removed).
 */
import { concatBytes, fourcc, latin1, setU32le, u16be, u32be, u32le } from "./bytes";
import { fail } from "./errors";
import {
  CANONICAL_DISPLAY_P3_ICC,
  CANONICAL_DISPLAY_P3_PNG_ICCP_CHUNK,
  MAX_ICC_BYTES,
  classifyIccProfile,
  classifyPngCicp,
  isCanonicalDisplayP3Icc,
  isCanonicalDisplayP3PngIccpData,
  safeInflateIcc,
} from "./icc";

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

const ICC_SIG = "ICC_PROFILE\0";

/** One APP2 segment carrying the whole canonical Display P3 profile (seq 1 of 1). */
export const CANONICAL_JPEG_APP2: Uint8Array = (() => {
  const len = 2 + ICC_SIG.length + 2 + CANONICAL_DISPLAY_P3_ICC.length;
  const out = new Uint8Array(2 + len);
  out.set([0xff, 0xe2, len >> 8, len & 0xff]);
  for (let i = 0; i < ICC_SIG.length; i++) out[4 + i] = ICC_SIG.charCodeAt(i);
  out.set([1, 1], 4 + ICC_SIG.length);
  out.set(CANONICAL_DISPLAY_P3_ICC, 6 + ICC_SIG.length);
  return out;
})();

const isIccApp2 = (b: Uint8Array, s: JpegSegment) => s.marker === 0xe2 && startsWith(b, s.dataStart, ICC_SIG) && s.dataEnd - s.dataStart >= ICC_SIG.length + 2;

/** Reassemble the (possibly multi-segment) ICC profile; null when inconsistent or too large. */
export function jpegIccProfile(b: Uint8Array, segments: JpegSegment[]): Uint8Array | null {
  const pieces = segments.filter((s) => isIccApp2(b, s));
  if (pieces.length === 0 || pieces.length > 255) return null;
  const count = b[pieces[0]!.dataStart + ICC_SIG.length + 1]!;
  if (count !== pieces.length) return null;
  const bySeq = new Map<number, Uint8Array>();
  let total = 0;
  for (const s of pieces) {
    const seq = b[s.dataStart + ICC_SIG.length]!;
    if (b[s.dataStart + ICC_SIG.length + 1] !== count || seq < 1 || seq > count || bySeq.has(seq)) return null;
    const body = b.subarray(s.dataStart + ICC_SIG.length + 2, s.dataEnd);
    total += body.length;
    if (total > MAX_ICC_BYTES) return null;
    bySeq.set(seq, body);
  }
  return concatBytes([...Array(count).keys()].map((i) => bySeq.get(i + 1)!));
}

export const ROTATED_JPEG_REASON = "rotated JPEG needs re-encoding";

/** True when `b` is a JPEG whose EXIF Orientation tag is not 1 (needs pixel rotation via re-encode). */
export function isRotatedJpeg(b: Uint8Array): boolean {
  if (sniffImage(b) !== "jpeg") return false;
  let parsed;
  try {
    parsed = parseJpeg(b);
  } catch {
    return false;
  }
  for (const seg of parsed.segments) {
    if (seg.marker === 0xe1) {
      const o = exifOrientation(b, seg);
      if (o !== null && o !== 1) return true;
    }
  }
  return false;
}

export function stripJpeg(b: Uint8Array): Uint8Array {
  const { segments } = parseJpeg(b);
  const icc = jpegIccProfile(b, segments);
  const p3 = icc !== null && classifyIccProfile(icc) === "display-p3";
  const parts: Uint8Array[] = [new Uint8Array([0xff, 0xd8])];
  let iccAdded = !p3;
  const addIcc = () => {
    if (!iccAdded) parts.push(CANONICAL_JPEG_APP2);
    iccAdded = true;
  };
  for (const s of segments) {
    if (s.marker !== 0xe0) addIcc();
    if (s.marker === 0xe1) {
      const o = exifOrientation(b, s);
      if (o !== null && o !== 1) fail(ROTATED_JPEG_REASON);
      continue;
    }
    if (s.marker === 0xe0) {
      if (!startsWith(b, s.dataStart, "JFIF\0") || s.dataEnd - s.dataStart < 14) continue;
      const jfif = new Uint8Array(18);
      jfif.set([0xff, 0xe0, 0x00, 0x10]);
      jfif.set(b.subarray(s.dataStart, s.dataStart + 12), 4);
      // thumbnail width/height = 0 (bytes 16, 17)
      parts.push(jfif);
      addIcc();
      continue;
    }
    if (s.marker === 0xee) {
      if (startsWith(b, s.dataStart, "Adobe")) parts.push(b.subarray(s.start, s.end));
      continue;
    }
    if (isImageMarker(s.marker)) parts.push(b.subarray(s.start, s.end));
    // everything else (APP1..APP15 except Adobe, COM, unknown) is dropped
  }
  addIcc();
  parts.push(new Uint8Array([0xff, 0xd9]));
  return concatBytes(parts);
}

const isCanonicalApp2 = (b: Uint8Array, s: JpegSegment) =>
  s.marker === 0xe2 &&
  s.end - s.start === CANONICAL_JPEG_APP2.length &&
  isIccApp2(b, s) &&
  b[s.dataStart + ICC_SIG.length] === 1 &&
  b[s.dataStart + ICC_SIG.length + 1] === 1 &&
  isCanonicalDisplayP3Icc(b.subarray(s.dataStart + ICC_SIG.length + 2, s.dataEnd));

export function auditJpeg(b: Uint8Array): string[] {
  const problems: string[] = [];
  let parsed;
  try {
    parsed = parseJpeg(b);
  } catch {
    return ["unreadable JPEG"];
  }
  if (parsed.trailer !== b.length) problems.push("bytes after end of image");
  let canonicalIcc = 0;
  for (const s of parsed.segments) {
    if (isImageMarker(s.marker)) continue;
    if (isCanonicalApp2(b, s)) {
      if (++canonicalIcc > 1) problems.push("more than one ICC profile");
      continue;
    }
    if (s.marker === 0xe0 && startsWith(b, s.dataStart, "JFIF\0") && s.dataEnd - s.dataStart === 14 && b[s.dataStart + 12] === 0 && b[s.dataStart + 13] === 0) continue;
    if (s.marker === 0xee && startsWith(b, s.dataStart, "Adobe")) continue;
    problems.push(`segment 0x${s.marker.toString(16)}`);
  }
  const headers = latin1(concatBytes(parsed.segments.filter((s) => s.marker !== 0xda && !isCanonicalApp2(b, s)).map((s) => b.subarray(s.start, s.end))));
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

/** Colour space the PNG declares through iCCP or cICP (never throws). */
export function pngColorSpace(b: Uint8Array, chunks: { type: string; start: number; end: number }[]): "display-p3" | "srgb" | "other" | null {
  const cicp = chunks.find((c) => c.type === "cICP");
  if (cicp) return classifyPngCicp(b.subarray(cicp.start + 8, cicp.end - 4));
  const iccp = chunks.find((c) => c.type === "iCCP");
  if (!iccp) return null;
  const data = b.subarray(iccp.start + 8, iccp.end - 4);
  const nul = data.indexOf(0);
  if (nul < 1 || nul > 79 || data[nul + 1] !== 0) return "other";
  const profile = safeInflateIcc(data.subarray(nul + 2));
  return profile ? classifyIccProfile(profile) : "other";
}

const PNG_SRGB_CHUNKS = new Set(["sRGB", "gAMA", "cHRM"]);

export function stripPng(b: Uint8Array): Uint8Array {
  const { chunks } = parsePng(b);
  const p3 = pngColorSpace(b, chunks) === "display-p3";
  const parts: Uint8Array[] = [b.subarray(0, 8)];
  for (const c of chunks) {
    if (!PNG_KEEP.has(c.type) || (p3 && PNG_SRGB_CHUNKS.has(c.type))) continue;
    parts.push(b.subarray(c.start, c.end));
    // iCCP must come before PLTE and IDAT; IHDR is always first.
    if (p3 && c.type === "IHDR") parts.push(CANONICAL_DISPLAY_P3_PNG_ICCP_CHUNK);
  }
  return concatBytes(parts);
}

export function auditPng(b: Uint8Array): string[] {
  let parsed;
  try {
    parsed = parsePng(b);
  } catch {
    return ["unreadable PNG"];
  }
  const problems: string[] = [];
  let iccp = 0;
  let seenImage = false;
  for (const c of parsed.chunks) {
    if (c.type === "PLTE" || c.type === "IDAT") seenImage = true;
    if (c.type === "iCCP") {
      iccp++;
      if (!isCanonicalDisplayP3PngIccpData(b.subarray(c.start + 8, c.end - 4))) problems.push("chunk iCCP (not canonical)");
      if (seenImage) problems.push("iCCP after image data");
      continue;
    }
    if (!PNG_KEEP.has(c.type)) problems.push(`chunk ${c.type}`);
  }
  if (iccp > 1) problems.push("more than one iCCP");
  if (iccp > 0 && parsed.chunks.some((c) => c.type === "sRGB")) problems.push("iCCP together with sRGB");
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

/** RIFF ICCP chunk carrying the canonical profile (512 bytes, so no padding byte). */
export const CANONICAL_WEBP_ICCP: Uint8Array = (() => {
  const out = new Uint8Array(8 + CANONICAL_DISPLAY_P3_ICC.length + (CANONICAL_DISPLAY_P3_ICC.length & 1));
  out.set([0x49, 0x43, 0x43, 0x50]);
  setU32le(out, 4, CANONICAL_DISPLAY_P3_ICC.length);
  out.set(CANONICAL_DISPLAY_P3_ICC, 8);
  return out;
})();

const webpPayload = (b: Uint8Array, c: { start: number; end: number }) => b.subarray(c.start + 8, c.start + 8 + u32le(b, c.start + 4));

export function stripWebp(b: Uint8Array): Uint8Array {
  const { chunks } = parseWebp(b);
  const iccp = chunks.find((c) => c.type === "ICCP");
  const hasVp8x = chunks.some((c) => c.type === "VP8X");
  // ICCP needs the extended (VP8X) format; without it the profile is dropped (shown as sRGB).
  const p3 = hasVp8x && iccp !== undefined && classifyIccProfile(webpPayload(b, iccp)) === "display-p3";
  const kept: Uint8Array[] = [];
  for (const c of chunks) {
    if (!WEBP_KEEP.has(c.type)) continue;
    const bytes = b.slice(c.start, c.end);
    if (c.type === "VP8X" && bytes.length > 8) {
      bytes[8] = bytes[8]! & ~(0x20 | 0x08 | 0x04);
      if (p3) bytes[8] = bytes[8]! | 0x20;
    }
    kept.push(bytes);
    // ICCP must follow VP8X directly.
    if (p3 && c.type === "VP8X") kept.push(CANONICAL_WEBP_ICCP);
  }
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
  const problems: string[] = [];
  let iccp = 0;
  for (const c of parsed.chunks) {
    if (c.type === "ICCP") {
      iccp++;
      if (!isCanonicalDisplayP3Icc(webpPayload(b, c))) problems.push("chunk ICCP (not canonical)");
      continue;
    }
    if (!WEBP_KEEP.has(c.type)) problems.push(`chunk ${c.type.trim()}`);
  }
  if (iccp > 1) problems.push("more than one ICCP");
  const vp8x = parsed.chunks.find((c) => c.type === "VP8X");
  if (vp8x && (b[vp8x.start + 8]! & (0x08 | 0x04)) !== 0) problems.push("VP8X metadata flags");
  const iccFlag = vp8x !== undefined && (b[vp8x.start + 8]! & 0x20) !== 0;
  if (iccFlag !== iccp > 0) problems.push("VP8X ICC flag does not match ICCP");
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
