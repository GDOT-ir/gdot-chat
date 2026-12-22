/**
 * Phase 2 round 7 test builders: synthetic MP4/M4A, JPEG, PNG and WebP files built in memory,
 * with or without the metadata a phone writes (GPS, device make/model, dates, XMP, IPTC,
 * comments, timed location tracks, appended trailers). No real photos or personal data.
 */
const enc = new TextEncoder();

function u32(v: number): Uint8Array {
  return new Uint8Array([(v >>> 24) & 0xff, (v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff]);
}
function u16(v: number): Uint8Array {
  return new Uint8Array([(v >>> 8) & 0xff, v & 0xff]);
}
function cat(...parts: (Uint8Array | string)[]): Uint8Array {
  const bs = parts.map((p) => (typeof p === "string" ? enc.encode(p) : p));
  const out = new Uint8Array(bs.reduce((n, b) => n + b.length, 0));
  let o = 0;
  for (const b of bs) {
    out.set(b, o);
    o += b.length;
  }
  return out;
}
/** latin1 string → bytes (so "©" is one byte 0xA9 as in MP4 box types). */
function l1(s: string): Uint8Array {
  return new Uint8Array([...s].map((c) => c.charCodeAt(0) & 0xff));
}
export function box(type: string, ...body: (Uint8Array | string)[]): Uint8Array {
  const b = cat(...body);
  return cat(u32(8 + b.length), l1(type), b);
}
function full(type: string, version: number, flags: number, ...body: (Uint8Array | string)[]): Uint8Array {
  return box(type, new Uint8Array([version, (flags >> 16) & 0xff, (flags >> 8) & 0xff, flags & 0xff]), ...body);
}

/** Deterministic bytes (no randomness so expected outputs are stable). */
export function patternBytes(n: number, seed = 1): Uint8Array {
  const out = new Uint8Array(n);
  let x = (seed * 2654435761) >>> 0 || 1;
  for (let i = 0; i < n; i++) {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    out[i] = x & 0xff;
  }
  return out;
}

export type TrackSpec = { handler: "vide" | "soun" | "meta" | "text"; samples: Uint8Array[] };

export interface Mp4Spec {
  tracks: TrackSpec[];
  /** Add the metadata phones write: location, make/model, software, dates, XMP, free boxes. */
  dirty?: boolean;
  /** Put moov before mdat ("fast start"); default false (mdat first, as recorders write). */
  moovFirst?: boolean;
  co64?: boolean;
  trailer?: Uint8Array;
  /** Pad the mdat so the file is exactly this many bytes (when possible). */
  totalSize?: number;
  brand?: string;
}

export const GPS_TEXT = "+35.6892+051.3890/";
export const DEVICE_TEXT = "PhoneMaker ModelX-42";

function times(dirty: boolean, v1 = false): Uint8Array {
  const t = dirty ? 3_800_000_000 : 0;
  return v1 ? cat(u32(0), u32(t), u32(0), u32(t)) : cat(u32(t), u32(t));
}

function trak(spec: TrackSpec, id: number, offsets: number[], dirty: boolean, co64: boolean): Uint8Array {
  const n = spec.samples.length;
  const tkhd = full("tkhd", 0, 7, times(dirty), u32(id), u32(0), u32(1000), new Uint8Array(8), u16(0), u16(0), u16(0x0100), u16(0), new Uint8Array(36), u32(0), u32(0));
  const mdhd = full("mdhd", dirty ? 1 : 0, 0, times(dirty, dirty), u32(1000), dirty ? cat(u32(0), u32(1000)) : u32(1000), u16(0x55c4), u16(0));
  const hdlr = full("hdlr", 0, 0, u32(0), spec.handler, new Uint8Array(12), dirty ? "Handler\0" : "\0");
  const header = spec.handler === "vide" ? full("vmhd", 0, 1, new Uint8Array(8)) : spec.handler === "soun" ? full("smhd", 0, 0, new Uint8Array(4)) : full("nmhd", 0, 0);
  const dinf = box("dinf", full("dref", 0, 0, u32(1), full("url ", 0, 1)));
  const stsd = full("stsd", 0, 0, u32(0));
  const stts = full("stts", 0, 0, u32(1), u32(n), u32(1));
  const stsc = full("stsc", 0, 0, u32(1), u32(1), u32(1), u32(1));
  const stsz = full("stsz", 0, 0, u32(0), u32(n), ...spec.samples.map((s) => u32(s.length)));
  const stco = co64 ? full("co64", 0, 0, u32(n), ...offsets.map((o) => cat(u32(0), u32(o)))) : full("stco", 0, 0, u32(n), ...offsets.map((o) => u32(o)));
  const stbl = box("stbl", stsd, stts, stsc, stsz, stco);
  const minf = box("minf", header, dinf, stbl);
  const mdia = box("mdia", mdhd, hdlr, minf);
  const extra = dirty ? [box("udta", box("\xa9xyz", u16(GPS_TEXT.length), u16(0), GPS_TEXT)), box("free", new Uint8Array(16))] : [];
  return box("trak", tkhd, mdia, ...extra);
}

function moovBox(spec: Mp4Spec, offsets: number[][]): Uint8Array {
  const dirty = !!spec.dirty;
  const mvhd = full("mvhd", 0, 0, times(dirty), u32(1000), u32(1000), u32(0x00010000), u16(0x0100), new Uint8Array(10), new Uint8Array(36), new Uint8Array(24), u32(spec.tracks.length + 1));
  const traks = spec.tracks.map((t, i) => trak(t, i + 1, offsets[i]!, dirty, !!spec.co64));
  const extra = dirty
    ? [
        box(
          "udta",
          box("\xa9xyz", u16(GPS_TEXT.length), u16(0), GPS_TEXT),
          box("\xa9mak", u16(10), u16(0), "PhoneMaker"),
          box("\xa9mod", u16(10), u16(0), "ModelX-42 "),
          box("\xa9swr", u16(8), u16(0), "OS 17.1 "),
          box("\xa9day", u16(20), u16(0), "2026-12-10T10:00:00Z"),
        ),
        full(
          "meta",
          0,
          0,
          full("hdlr", 0, 0, u32(0), "mdta", new Uint8Array(12), "\0"),
          full("keys", 0, 0, u32(1), box("mdta", "com.apple.quicktime.location.ISO6709")),
          box("ilst", box("\0\0\0\x01", box("data", u32(1), u32(0), GPS_TEXT))),
        ),
        box("uuid", patternBytes(16, 9), `<x:xmpmeta>${DEVICE_TEXT}</x:xmpmeta>`),
      ]
    : [];
  return box("moov", mvhd, ...traks, ...extra);
}

/** Builds an MP4. Samples are laid out in mdat track by track. */
export function buildMp4(spec: Mp4Spec): Uint8Array {
  const ftyp = box("ftyp", spec.brand ?? "isom", u32(0x200), "isomiso2mp41");
  const topDirty = spec.dirty ? [box("free", new Uint8Array(32)), box("uuid", patternBytes(16, 3), `XMP ${DEVICE_TEXT}`)] : [];
  const samplesFlat = spec.tracks.flatMap((t) => t.samples);
  const dataLen = samplesFlat.reduce((n, s) => n + s.length, 0);
  const placeholder = spec.tracks.map((t) => t.samples.map(() => 0));
  const moovLen = moovBox(spec, placeholder).length;
  const preLen = ftyp.length + topDirty.reduce((n, b) => n + b.length, 0);
  let padding = 0;
  const fixed = preLen + moovLen + 8 + dataLen + (spec.trailer?.length ?? 0);
  if (spec.totalSize !== undefined) {
    if (spec.totalSize < fixed) throw new Error(`totalSize too small (min ${fixed})`);
    padding = spec.totalSize - fixed;
  }
  const mdatStart = spec.moovFirst ? preLen + moovLen : preLen;
  let cursor = mdatStart + 8;
  const offsets = spec.tracks.map((t) =>
    t.samples.map((s) => {
      const o = cursor;
      cursor += s.length;
      return o;
    }),
  );
  const moov = moovBox(spec, offsets);
  const mdat = box("mdat", ...samplesFlat, new Uint8Array(padding));
  const parts = spec.moovFirst ? [ftyp, ...topDirty, moov, mdat] : [ftyp, ...topDirty, mdat, moov];
  return cat(...parts, spec.trailer ?? new Uint8Array(0));
}

/** A clean single-track recording (what the sanitizer passes through unchanged). */
export function cleanRecording(opts: { kind?: "voice" | "video"; totalSize?: number; seed?: number } = {}): Uint8Array {
  const seed = opts.seed ?? 1;
  const tracks: TrackSpec[] =
    opts.kind === "video"
      ? [
          { handler: "vide", samples: [patternBytes(300, seed), patternBytes(200, seed + 1)] },
          { handler: "soun", samples: [patternBytes(100, seed + 2)] },
        ]
      : [{ handler: "soun", samples: [patternBytes(120, seed), patternBytes(80, seed + 1)] }];
  return buildMp4({ tracks, totalSize: opts.totalSize });
}

/** A recording with everything a phone may add, including a timed location track. */
export function dirtyRecording(opts: { kind?: "voice" | "video"; moovFirst?: boolean; seed?: number; co64?: boolean } = {}): Uint8Array {
  const seed = opts.seed ?? 1;
  const location = { handler: "meta" as const, samples: [enc.encode(`LOC${GPS_TEXT}LOC`), enc.encode(`DEV${DEVICE_TEXT}DEV`)] };
  const tracks: TrackSpec[] =
    opts.kind === "video"
      ? [{ handler: "vide", samples: [patternBytes(300, seed)] }, location, { handler: "soun", samples: [patternBytes(100, seed + 2)] }]
      : [{ handler: "soun", samples: [patternBytes(120, seed)] }, location];
  return buildMp4({ tracks, dirty: true, moovFirst: opts.moovFirst, co64: opts.co64, trailer: enc.encode(`TRAILER${GPS_TEXT}`) });
}

// ---------- images ----------

function seg(marker: number, ...body: (Uint8Array | string)[]): Uint8Array {
  const b = cat(...body);
  return cat(new Uint8Array([0xff, marker]), u16(b.length + 2), b);
}

/** TIFF/EXIF block (big-endian) with Orientation, Make/Model and a GPS IFD pointer + GPS data. */
function exif(orientation: number): Uint8Array {
  const entries = 4;
  const ifd0 = 8;
  const dataStart = ifd0 + 2 + entries * 12 + 4;
  const make = "PhoneMaker\0";
  const model = "ModelX-42\0\0\0";
  const gpsIfd = dataStart + make.length + model.length;
  const entry = (tag: number, type: number, count: number, value: Uint8Array) => cat(u16(tag), u16(type), u32(count), value);
  const tiff = cat(
    "MM",
    u16(42),
    u32(ifd0),
    u16(entries),
    entry(0x010f, 2, make.length, u32(dataStart)),
    entry(0x0110, 2, model.length, u32(dataStart + make.length)),
    entry(0x0112, 3, 1, cat(u16(orientation), u16(0))),
    entry(0x8825, 4, 1, u32(gpsIfd)),
    u32(0),
    make,
    model,
    u16(1),
    entry(0x0002, 2, 4, l1("N35\0")),
    u32(0),
    GPS_TEXT,
  );
  return cat("Exif\0\0", tiff);
}

/** A structurally valid (tiny) baseline JPEG; pixels are not meant to decode. */
export function buildJpeg(opts: { dirty?: boolean; orientation?: number; trailer?: boolean; seed?: number } = {}): Uint8Array {
  const scan = patternBytes(200, opts.seed ?? 5).map((b) => (b === 0xff ? 0xfe : b));
  const parts: Uint8Array[] = [new Uint8Array([0xff, 0xd8])];
  parts.push(seg(0xe0, "JFIF\0", new Uint8Array([1, 1, 0, 0, 1, 0, 1]), new Uint8Array(opts.dirty ? [1, 1, 1, 2, 3] : [0, 0])));
  if (opts.dirty) {
    parts.push(seg(0xe1, exif(opts.orientation ?? 1)));
    parts.push(seg(0xe1, `http://ns.adobe.com/xap/1.0/\0<x:xmpmeta>${DEVICE_TEXT} ${GPS_TEXT}</x:xmpmeta>`));
    parts.push(seg(0xe2, "ICC_PROFILE\0", new Uint8Array([1, 1]), patternBytes(40, 2)));
    parts.push(seg(0xe2, "MPF\0", patternBytes(20, 3)));
    parts.push(seg(0xed, "Photoshop 3.0\0", `8BIM IPTC ${GPS_TEXT}`));
    parts.push(seg(0xeb, "HDR MakerNote ", DEVICE_TEXT));
    parts.push(seg(0xfe, `comment ${DEVICE_TEXT}`));
  } else if (opts.orientation) {
    parts.push(seg(0xe1, exif(opts.orientation)));
  }
  parts.push(seg(0xee, "Adobe", new Uint8Array([0, 100, 0, 0, 0, 0, 1])));
  parts.push(seg(0xdb, new Uint8Array([0]), patternBytes(64, 7).map((b) => b | 1)));
  parts.push(seg(0xc0, new Uint8Array([8]), u16(8), u16(8), new Uint8Array([1, 1, 0x11, 0])));
  parts.push(seg(0xc4, new Uint8Array([0]), new Uint8Array(16).fill(0).map((_, i) => (i === 0 ? 1 : 0)), new Uint8Array([0])));
  parts.push(seg(0xda, new Uint8Array([1, 1, 0, 0, 63, 0])));
  parts.push(scan, new Uint8Array([0xff, 0xd0]), scan.slice(0, 20), new Uint8Array([0xff, 0x00, 0x12]));
  parts.push(new Uint8Array([0xff, 0xd9]));
  if (opts.trailer) parts.push(cat("MotionPhoto_Data", buildMp4({ tracks: [{ handler: "vide", samples: [patternBytes(50, 4)] }], dirty: true })));
  return cat(...parts);
}

function crc32(b: Uint8Array): number {
  let c = ~0;
  for (const x of b) {
    c ^= x;
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return ~c >>> 0;
}
function chunk(type: string, data: Uint8Array | string): Uint8Array {
  const d = typeof data === "string" ? enc.encode(data) : data;
  return cat(u32(d.length), type, d, u32(crc32(cat(type, d))));
}

export function buildPng(opts: { dirty?: boolean; trailer?: boolean } = {}): Uint8Array {
  const parts = [new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", cat(u32(4), u32(4), new Uint8Array([8, 2, 0, 0, 0])))];
  parts.push(chunk("sRGB", new Uint8Array([0])));
  if (opts.dirty) {
    parts.push(chunk("tEXt", `Author\0${DEVICE_TEXT}`));
    parts.push(chunk("iTXt", `XML:com.adobe.xmp\0\0\0\0\0<x:xmpmeta>${GPS_TEXT}</x:xmpmeta>`));
    parts.push(chunk("zTXt", cat("Comment\0", new Uint8Array([0]), patternBytes(10, 1))));
    parts.push(chunk("tIME", new Uint8Array([7, 234, 12, 10, 10, 0, 0])));
    parts.push(chunk("eXIf", exif(1).subarray(6)));
    parts.push(chunk("iCCP", cat("Phone P3\0", new Uint8Array([0]), patternBytes(20, 2))));
  }
  parts.push(chunk("IDAT", patternBytes(30, 8)), chunk("IEND", new Uint8Array(0)));
  if (opts.trailer) parts.push(enc.encode(`hidden ${GPS_TEXT}`));
  return cat(...parts);
}

function riffChunk(type: string, data: Uint8Array | string): Uint8Array {
  const d = typeof data === "string" ? enc.encode(data) : data;
  const le = new Uint8Array([d.length & 0xff, (d.length >> 8) & 0xff, (d.length >> 16) & 0xff, (d.length >>> 24) & 0xff]);
  return cat(type, le, d, d.length & 1 ? new Uint8Array([0]) : new Uint8Array(0));
}

export function buildWebp(opts: { dirty?: boolean } = {}): Uint8Array {
  const flags = opts.dirty ? 0x20 | 0x08 | 0x04 : 0;
  const chunks = [riffChunk("VP8X", new Uint8Array([flags, 0, 0, 0, 3, 0, 0, 3, 0, 0]))];
  if (opts.dirty) chunks.push(riffChunk("ICCP", patternBytes(21, 2)));
  chunks.push(riffChunk("VP8 ", patternBytes(40, 6)));
  if (opts.dirty) {
    chunks.push(riffChunk("EXIF", exif(1).subarray(6)));
    chunks.push(riffChunk("XMP ", `<x:xmpmeta>${DEVICE_TEXT} ${GPS_TEXT}</x:xmpmeta>`));
  }
  const body = cat(...chunks);
  const size = 4 + body.length;
  return cat("RIFF", new Uint8Array([size & 0xff, (size >> 8) & 0xff, (size >> 16) & 0xff, (size >>> 24) & 0xff]), "WEBP", body);
}

/** True when any of the known private markers appears anywhere in the bytes. */
export function containsPrivateMarkers(b: Uint8Array): string[] {
  let s = "";
  for (let i = 0; i < b.length; i += 8192) s += String.fromCharCode(...b.subarray(i, i + 8192));
  return [GPS_TEXT, DEVICE_TEXT, "PhoneMaker", "Exif\0", "<x:xmpmeta", "\xa9xyz", "com.apple.quicktime", "Photoshop 3.0", "ICC_PROFILE", "TRAILER", "MotionPhoto"].filter((m) => s.includes(m));
}

// ---------------------------------------------------------------------------------------------
// GC-15: synthetic PDF and Office (docx / xlsx / pptx) documents with the metadata an editor
// writes (author, company, producer, dates, XMP, comments). Content markers prove the body
// survives cleaning.
// ---------------------------------------------------------------------------------------------

export const DOC_AUTHOR = "Doc Author Zed";
export const DOC_EDITOR = "Second Editor Quill";
export const DOC_COMPANY = "Secret Corp Ltd";
export const DOC_BODY = "Hello document body";
/** Private strings a cleaned document must not contain. */
export const DOC_PRIVATE_MARKERS = [DOC_AUTHOR, DOC_EDITOR, DOC_COMPANY, DEVICE_TEXT, "D:2024", "2024-05-06T07:08:09Z"];

export function containsDocumentMarkers(b: Uint8Array): string[] {
  let s = "";
  for (let i = 0; i < b.length; i += 8192) s += String.fromCharCode(...b.subarray(i, i + 8192));
  return DOC_PRIVATE_MARKERS.filter((m) => s.includes(m));
}

export type PdfSpec = {
  dirty?: boolean;
  /** An incremental update with a second information dictionary revision. */
  incremental?: boolean;
  /** The XMP stream is compressed (FlateDecode). */
  compressedXmp?: (b: Uint8Array) => Uint8Array;
  encrypted?: boolean;
  /** The information dictionary lives inside a compressed object stream. */
  infoInObjectStream?: boolean;
};

export function buildPdf(spec: PdfSpec = {}): Uint8Array {
  const parts: string[] = [];
  const offsets: number[] = [];
  let len = 0;
  const push = (s: string) => {
    parts.push(s);
    len += s.length;
  };
  const obj = (n: number, body: string) => {
    offsets[n] = len;
    push(`${n} 0 obj\n${body}\nendobj\n`);
  };
  push("%PDF-1.7\n%\xe2\xe3\xcf\xd3\n");
  const content = `BT /F1 12 Tf 20 100 Td (${DOC_BODY}) Tj ET`;
  obj(1, `<< /Type /Catalog /Pages 2 0 R${spec.dirty ? " /Metadata 5 0 R" : ""} >>`);
  obj(2, "<< /Type /Pages /Kids [3 0 R] /Count 1 >>");
  obj(3, "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Contents 4 0 R >>");
  obj(4, `<< /Length ${content.length} >>\nstream\n${content}\nendstream`);
  let size = 5;
  let infoRef = "";
  if (spec.dirty) {
    const xmp =
      `<?xpacket begin="" id="W5M0MpCehiHzreSzNTczkc9d"?><x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">` +
      `<rdf:Description xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:xmp="http://ns.adobe.com/xap/1.0/" xmlns:pdf="http://ns.adobe.com/pdf/1.3/">` +
      `<dc:creator>${DOC_AUTHOR}</dc:creator><xmp:CreatorTool>${DEVICE_TEXT}</xmp:CreatorTool><pdf:Producer>${DEVICE_TEXT}</pdf:Producer>` +
      `<xmp:CreateDate>2024-05-06T07:08:09Z</xmp:CreateDate></rdf:Description></rdf:RDF></x:xmpmeta><?xpacket end="w"?>`;
    if (spec.compressedXmp) {
      const z = spec.compressedXmp(enc.encode(xmp));
      const raw = String.fromCharCode(...z);
      obj(5, `<< /Type /Metadata /Subtype /XML /Filter /FlateDecode /Length ${raw.length} >>\nstream\n${raw}\nendstream`);
    } else {
      obj(5, `<< /Type /Metadata /Subtype /XML /Length ${xmp.length} >>\nstream\n${xmp}\nendstream`);
    }
    const info = `<< /Author (${DOC_AUTHOR}) /Producer (${DEVICE_TEXT}) /Creator (${DEVICE_TEXT}) /CreationDate (D:20240506070809Z) /Title (Private \\(draft\\)) >>`;
    if (spec.infoInObjectStream) {
      const objStm = `6 0 ${info}`;
      obj(7, `<< /Type /ObjStm /N 1 /First 4 /Length ${objStm.length} >>\nstream\n${objStm}\nendstream`);
      size = 8;
    } else {
      obj(6, info);
      size = 7;
    }
    infoRef = " /Info 6 0 R";
  }
  let encryptRef = "";
  if (spec.encrypted) {
    obj(size, "<< /Filter /Standard /V 2 /R 3 /Length 128 /P -4 /O <00> /U <00> >>");
    encryptRef = ` /Encrypt ${size} 0 R /ID [<0102> <0102>]`;
    size++;
  }
  const xref = (from: number, to: number, prev?: number) => {
    const at = len;
    let s = `xref\n${from} ${to - from}\n`;
    for (let n = from; n < to; n++) {
      s += n === 0 ? "0000000000 65535 f \n" : `${String(offsets[n] ?? 0).padStart(10, "0")} 00000 ${offsets[n] === undefined ? "f" : "n"} \n`;
    }
    push(s);
    push(`trailer\n<< /Size ${size} /Root 1 0 R${infoRef}${encryptRef}${prev !== undefined ? ` /Prev ${prev}` : ""} >>\nstartxref\n${at}\n%%EOF\n`);
    return at;
  };
  const first = xref(0, size);
  if (spec.incremental && spec.dirty && !spec.infoInObjectStream) {
    obj(6, `<< /Author (${DOC_EDITOR}) /ModDate (D:20240607080910Z) /Producer (${DEVICE_TEXT}) >>`);
    const at = len;
    push(`xref\n6 1\n${String(offsets[6]).padStart(10, "0")} 00000 n \n`);
    push(`trailer\n<< /Size ${size} /Root 1 0 R${infoRef} /Prev ${first} >>\nstartxref\n${at}\n%%EOF\n`);
  }
  return l1(parts.join(""));
}

export type OfficeKind = "docx" | "xlsx" | "pptx";

const CT_NS = "http://schemas.openxmlformats.org/package/2006/content-types";
const REL_NS = "http://schemas.openxmlformats.org/package/2006/relationships";
const R_COMMENTS = "http://schemas.openxmlformats.org/officeDocument/2006/relationships/comments";

/**
 * Office Open XML package as a map of part name → bytes (zip it with fflate's zipSync, passing a
 * dirty mtime). `dirty` adds docProps (core / app / custom), comments and comment authors.
 */
export function officeParts(kind: OfficeKind, dirty: boolean): Record<string, Uint8Array> {
  const p: Record<string, string> = {};
  const overrides: string[] = [];
  const rootRels: string[] = [];
  const main = kind === "docx" ? "word/document.xml" : kind === "xlsx" ? "xl/workbook.xml" : "ppt/presentation.xml";
  rootRels.push(`<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="${main}"/>`);
  overrides.push(`<Override PartName="/${main}" ContentType="application/vnd.main+xml"/>`);
  if (dirty) {
    p["docProps/core.xml"] =
      `<?xml version="1.0"?><cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/">` +
      `<dc:creator>${DOC_AUTHOR}</dc:creator><cp:lastModifiedBy>${DOC_EDITOR}</cp:lastModifiedBy><dcterms:created>2024-05-06T07:08:09Z</dcterms:created></cp:coreProperties>`;
    p["docProps/app.xml"] =
      `<?xml version="1.0"?><Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties"><Company>${DOC_COMPANY}</Company><Application>${DEVICE_TEXT}</Application></Properties>`;
    p["docProps/custom.xml"] = `<?xml version="1.0"?><Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/custom-properties"><property name="Owner"><vt:lpwstr>${DOC_AUTHOR}</vt:lpwstr></property></Properties>`;
    rootRels.push(`<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/>`);
    rootRels.push(`<Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/extended-properties" Target="docProps/app.xml"/>`);
    rootRels.push(`<Relationship Id="rId4" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/custom-properties" Target="/docProps/custom.xml"/>`);
    overrides.push(`<Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>`);
    overrides.push(`<Override PartName="/docProps/app.xml" ContentType="application/vnd.openxmlformats-officedocument.extended-properties+xml"/>`);
    overrides.push(`<Override PartName="/docProps/custom.xml" ContentType="application/vnd.openxmlformats-officedocument.custom-properties+xml"/>`);
  }
  if (kind === "docx") {
    const anchors = dirty ? `<w:commentRangeStart w:id="0"/>` : "";
    const anchorsEnd = dirty ? `<w:commentRangeEnd w:id="0"/><w:r><w:commentReference w:id="0"/></w:r>` : "";
    p["word/document.xml"] = `<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p>${anchors}<w:r><w:t>${DOC_BODY}</w:t></w:r>${anchorsEnd}</w:p></w:body></w:document>`;
    const rels = [`<Relationship Id="rIdStyles" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>`];
    p["word/styles.xml"] = `<?xml version="1.0"?><w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"/>`;
    if (dirty) {
      p["word/comments.xml"] = `<?xml version="1.0"?><w:comments xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:comment w:id="0" w:author="${DOC_AUTHOR}" w:date="2024-05-06T07:08:09Z"><w:p><w:r><w:t>private note</w:t></w:r></w:p></w:comment></w:comments>`;
      p["word/people.xml"] = `<?xml version="1.0"?><w15:people xmlns:w15="http://schemas.microsoft.com/office/word/2012/wordml"><w15:person w15:author="${DOC_EDITOR}"/></w15:people>`;
      rels.push(`<Relationship Id="rIdC" Type="${R_COMMENTS}" Target="comments.xml"/>`);
      rels.push(`<Relationship Id="rIdP" Type="http://schemas.microsoft.com/office/2011/relationships/people" Target="people.xml"/>`);
      overrides.push(`<Override PartName="/word/comments.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.comments+xml"/>`);
      overrides.push(`<Override PartName="/word/people.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.people+xml"/>`);
    }
    p["word/_rels/document.xml.rels"] = `<?xml version="1.0"?><Relationships xmlns="${REL_NS}">${rels.join("")}</Relationships>`;
  } else if (kind === "xlsx") {
    p["xl/workbook.xml"] = `<?xml version="1.0"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheets><sheet name="S" sheetId="1" r:id="rId1" xmlns:r="x"/></sheets></workbook>`;
    p["xl/_rels/workbook.xml.rels"] = `<?xml version="1.0"?><Relationships xmlns="${REL_NS}"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`;
    p["xl/worksheets/sheet1.xml"] = `<?xml version="1.0"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>${DOC_BODY}</t></is></c></row></sheetData></worksheet>`;
    if (dirty) {
      p["xl/comments1.xml"] = `<?xml version="1.0"?><comments xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><authors><author>${DOC_AUTHOR}</author></authors></comments>`;
      p["xl/threadedComments/threadedComment1.xml"] = `<?xml version="1.0"?><ThreadedComments><threadedComment dT="2024-05-06T07:08:09Z"/></ThreadedComments>`;
      p["xl/persons/person.xml"] = `<?xml version="1.0"?><personList><person displayName="${DOC_EDITOR}"/></personList>`;
      p["xl/worksheets/_rels/sheet1.xml.rels"] = `<?xml version="1.0"?><Relationships xmlns="${REL_NS}"><Relationship Id="rId1" Type="${R_COMMENTS}" Target="../comments1.xml"/><Relationship Id="rId2" Type="http://schemas.microsoft.com/office/2017/10/relationships/threadedComment" Target="../threadedComments/threadedComment1.xml"/></Relationships>`;
      overrides.push(`<Override PartName="/xl/comments1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.comments+xml"/>`);
      overrides.push(`<Override PartName="/xl/persons/person.xml" ContentType="application/vnd.ms-excel.person+xml"/>`);
    }
  } else {
    p["ppt/presentation.xml"] = `<?xml version="1.0"?><p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"/>`;
    p["ppt/_rels/presentation.xml.rels"] = `<?xml version="1.0"?><Relationships xmlns="${REL_NS}"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide1.xml"/>${dirty ? `<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/commentAuthors" Target="commentAuthors.xml"/>` : ""}</Relationships>`;
    p["ppt/slides/slide1.xml"] = `<?xml version="1.0"?><p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"><p:cSld><a:t xmlns:a="x">${DOC_BODY}</a:t></p:cSld>${dirty ? `<p188:commentRel xmlns:p188="y" r:id="rId9"/>` : ""}</p:sld>`;
    if (dirty) {
      p["ppt/commentAuthors.xml"] = `<?xml version="1.0"?><p:cmAuthorLst xmlns:p="z"><p:cmAuthor name="${DOC_AUTHOR}"/></p:cmAuthorLst>`;
      p["ppt/authors.xml"] = `<?xml version="1.0"?><p188:authorLst xmlns:p188="y"><p188:author name="${DOC_EDITOR}"/></p188:authorLst>`;
      p["ppt/comments/modernComment_1.xml"] = `<?xml version="1.0"?><p188:cmLst xmlns:p188="y"><p188:cm created="2024-05-06T07:08:09Z"/></p188:cmLst>`;
      p["ppt/slides/_rels/slide1.xml.rels"] = `<?xml version="1.0"?><Relationships xmlns="${REL_NS}"><Relationship Id="rId9" Type="http://schemas.microsoft.com/office/2018/10/relationships/comments" Target="../comments/modernComment_1.xml"/></Relationships>`;
      overrides.push(`<Override PartName="/ppt/commentAuthors.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.commentAuthors+xml"/>`);
    }
  }
  p["[Content_Types].xml"] = `<?xml version="1.0"?><Types xmlns="${CT_NS}"><Default Extension="xml" ContentType="application/xml"/><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>${overrides.join("")}</Types>`;
  p["_rels/.rels"] = `<?xml version="1.0"?><Relationships xmlns="${REL_NS}">${rootRels.join("")}</Relationships>`;
  const out: Record<string, Uint8Array> = {};
  for (const [k, v] of Object.entries(p)) out[k] = enc.encode(v);
  return out;
}

/** Every local-file-header date/time in a ZIP (DOS format), for "no original timestamps" checks. */
export function zipEntryDates(b: Uint8Array): { name: string; dosTime: number; dosDate: number }[] {
  const out: { name: string; dosTime: number; dosDate: number }[] = [];
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  let o = 0;
  while (o + 30 <= b.length && dv.getUint32(o, true) === 0x04034b50) {
    const flags = dv.getUint16(o + 6, true);
    const dosTime = dv.getUint16(o + 10, true);
    const dosDate = dv.getUint16(o + 12, true);
    const csize = dv.getUint32(o + 18, true);
    const nlen = dv.getUint16(o + 26, true);
    const xlen = dv.getUint16(o + 28, true);
    const name = new TextDecoder().decode(b.subarray(o + 30, o + 30 + nlen));
    out.push({ name, dosTime, dosDate });
    if (flags & 0x08) break; // data descriptor: sizes unknown here
    o += 30 + nlen + xlen + csize;
  }
  return out;
}
