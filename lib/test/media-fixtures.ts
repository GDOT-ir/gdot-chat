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
  const hdlr = full("hdlr", 0, 0, u32(0), spec.handler, new Uint8Array(12), "Handler\0");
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
