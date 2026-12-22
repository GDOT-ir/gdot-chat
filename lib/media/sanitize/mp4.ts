/**
 * Phase 2 round 7 + FEAT-10 (Option 3): remove metadata from MP4 / M4A / QuickTime files
 * (voice notes, video notes, video files) without re-encoding, in JS, the same on every platform:
 *
 * - top level: keep `ftyp`, `moov`, `mdat`; drop `udta`, `meta`, `uuid`, `free`/`skip`/`wide`
 *   and any bytes after the last box (appended trailers);
 * - inside `moov`: drop `udta`, `meta`, `uuid`, `free`/`skip`/`wide` at every level (these hold
 *   location `©xyz`, device make/model, software, dates, XMP);
 * - set creation/modification times in `mvhd`, `tkhd`, `mdhd` to 0;
 * - zero-fill `hdlr` handler name strings (`mdia/hdlr`, `minf/hdlr`, etc.) and 32-byte visual
 *   `stsd` `compressorname` strings in place;
 * - strip H.264 (AVC) and HEVC SEI `user_data_unregistered` (payload type 5) messages from
 *   codec config boxes (`avcC`/`hvcC`) and video samples in `mdat` (preserving non-type-5 SEI
 *   messages such as HDR metadata), rebuilding `mdat`, `stsz`, and `stco`/`co64` when bytes are
 *   removed;
 * - drop tracks that are not video or audio (timed metadata / location tracks) and blank
 *   their sample bytes inside `mdat`;
 * - fix chunk offsets (`stco`/`co64`) when the boxes before `mdat` or samples inside `mdat` change.
 *
 * Anything unexpected (fragmented files, unknown top-level boxes, broken sizes, malformed SEI)
 * throws MetadataStripError: the send is refused (fail closed). A file that is already clean
 * comes out byte-for-byte identical, so the result is deterministic (resume re-reads the same bytes).
 */
import type { RandomAccessFile } from "../random-access-file";

import { fourcc, setU32be, setU64be, u32be, u64be } from "./bytes";
import { fail } from "./errors";
import { sanitizeVideoStsd, stripVideoSampleSei } from "./mp4-sei";
import { SegmentedFile, type Segment } from "./segmented-file";

export const MP4_MAX_MOOV_BYTES = 32 * 1024 * 1024;

/** Containers we walk into inside `moov`. Other boxes are copied as they are. */
export const MP4_CONTAINERS = new Set(["moov", "trak", "mdia", "minf", "stbl", "edts", "dinf"]);
/** Boxes removed wherever they appear inside `moov`. */
export const MP4_DROP = new Set(["udta", "meta", "uuid", "free", "skip", "wide", "ilst", "keys", "XMP_", "pnot"]);
const TOP_KEEP = new Set(["ftyp", "moov", "mdat"]);
const TOP_DROP = new Set(["udta", "meta", "uuid", "free", "skip", "wide", "pnot"]);
export const MP4_KEEP_HANDLERS = new Set(["vide", "soun"]);
/** Boxes whose version-dependent header carries creation/modification time. */
export const MP4_TIMED = new Set(["mvhd", "tkhd", "mdhd"]);

export interface TopBox {
  type: string;
  start: number;
  header: number;
  size: number;
}

/** Walks the top-level boxes. `trailer` is the offset where unparseable trailing bytes begin. */
export async function walkTopLevel(file: RandomAccessFile): Promise<{ boxes: TopBox[]; trailer: number | null }> {
  const boxes: TopBox[] = [];
  let pos = 0;
  while (pos < file.size) {
    const remaining = file.size - pos;
    if (remaining < 8) return { boxes, trailer: pos };
    const h = await file.read(pos, Math.min(16, remaining));
    let size = u32be(h, 0);
    const type = fourcc(h, 4);
    let header = 8;
    if (size === 1) {
      if (remaining < 16) return { boxes, trailer: pos };
      try {
        size = u64be(h, 8);
      } catch {
        return { boxes, trailer: pos };
      }
      header = 16;
    } else if (size === 0) {
      size = remaining;
    }
    if (!/^[\x20-\x7e\xa9]{4}$/.test(type) || size < header || size > remaining) {
      if (boxes.length === 0) fail("not an MP4 file");
      return { boxes, trailer: pos };
    }
    boxes.push({ type, start: pos, header, size });
    pos += size;
  }
  return { boxes, trailer: null };
}

export interface Box {
  type: string;
  start: number;
  header: number;
  size: number;
  children?: Box[];
}

/** Parses boxes in buf[from, to). Containers listed in MP4_CONTAINERS get children. */
export function parseBoxes(buf: Uint8Array, from: number, to: number): Box[] {
  const out: Box[] = [];
  let pos = from;
  while (pos < to) {
    if (to - pos < 8) fail("truncated box");
    let size = u32be(buf, pos);
    const type = fourcc(buf, pos + 4);
    let header = 8;
    if (size === 1) {
      if (to - pos < 16) fail("truncated box");
      size = u64be(buf, pos + 8);
      header = 16;
    } else if (size === 0) {
      size = to - pos;
    }
    if (size < header || pos + size > to) fail(`bad box size (${type})`);
    const box: Box = { type, start: pos, header, size };
    if (MP4_CONTAINERS.has(type)) box.children = parseBoxes(buf, pos + header, pos + size);
    out.push(box);
    pos += size;
  }
  return out;
}

export function findChild(box: Box, ...path: string[]): Box | undefined {
  let cur: Box | undefined = box;
  for (const t of path) {
    cur = cur?.children?.find((c) => c.type === t);
    if (!cur) return undefined;
  }
  return cur;
}

export function handlerType(buf: Uint8Array, trak: Box): string | null {
  const hdlr = findChild(trak, "mdia", "hdlr");
  if (!hdlr || hdlr.size < hdlr.header + 12) return null;
  return fourcc(buf, hdlr.start + hdlr.header + 8);
}

/** True when a `hdlr` box carries any non-zero byte in its trailing handler name string. */
export function hdlrHasName(buf: Uint8Array, hdlr: Box): boolean {
  if (hdlr.size < hdlr.header + 24) fail("short hdlr");
  const from = hdlr.start + hdlr.header + 24;
  const to = hdlr.start + hdlr.size;
  for (let i = from; i < to; i++) if (buf[i] !== 0) return true;
  return false;
}

function zeroHdlrName(out: Uint8Array, at: number, box: Box): void {
  if (box.size < box.header + 24) fail("short hdlr");
  if (box.size > box.header + 24) out.fill(0, at + box.header + 24, at + box.size);
}

/** Reads creation and modification time of mvhd/tkhd/mdhd. */
export function readTimes(buf: Uint8Array, box: Box): [number, number] {
  const p = box.start + box.header;
  const version = buf[p]!;
  if (version === 1) {
    if (box.size < box.header + 20) fail(`short ${box.type}`);
    return [u64be(buf, p + 4), u64be(buf, p + 12)];
  }
  if (box.size < box.header + 12) fail(`short ${box.type}`);
  return [u32be(buf, p + 4), u32be(buf, p + 8)];
}

function zeroTimes(out: Uint8Array, at: number, box: Box, buf: Uint8Array): void {
  const p = at + box.header;
  if (buf[box.start + box.header] === 1) {
    if (box.size < box.header + 20) fail(`short ${box.type}`);
    out.fill(0, p + 4, p + 20);
  } else {
    if (box.size < box.header + 12) fail(`short ${box.type}`);
    out.fill(0, p + 4, p + 12);
  }
}

/** Chunk offsets of a track (stco or co64). */
export function chunkOffsets(buf: Uint8Array, stbl: Box): { offsets: number[]; box: Box; wide: boolean } {
  const stco = findChild(stbl, "stco");
  const co64 = findChild(stbl, "co64");
  const box = stco ?? co64;
  if (!box || (stco && co64)) fail("track without a single chunk offset table");
  const wide = box.type === "co64";
  const p = box.start + box.header;
  const count = u32be(buf, p + 4);
  const width = wide ? 8 : 4;
  if (p + 8 + count * width > box.start + box.size) fail("bad chunk offset table");
  const offsets: number[] = [];
  for (let i = 0; i < count; i++) offsets.push(wide ? u64be(buf, p + 8 + i * 8) : u32be(buf, p + 8 + i * 4));
  return { offsets, box, wide };
}

export interface SampleChunk {
  offset: number;
  sampleDescriptionIndex: number;
  firstSampleIndex: number;
  sampleSizes: number[];
}

/** Walks every chunk of a track with its file offset, sample description index, and per-sample sizes. */
export function trackSampleChunks(buf: Uint8Array, stbl: Box): { chunks: SampleChunk[]; sampleCount: number; fixedSampleSize: number } {
  const { offsets } = chunkOffsets(buf, stbl);
  const stsc = findChild(stbl, "stsc");
  const stsz = findChild(stbl, "stsz");
  if (!stsc || !stsz) fail("track without sample tables");
  const sp = stsc.start + stsc.header;
  const runs = u32be(buf, sp + 4);
  if (sp + 8 + runs * 12 > stsc.start + stsc.size) fail("bad stsc");
  const zp = stsz.start + stsz.header;
  const fixed = u32be(buf, zp + 4);
  const sampleCount = u32be(buf, zp + 8);
  if (fixed === 0 && zp + 12 + sampleCount * 4 > stsz.start + stsz.size) fail("bad stsz");
  const sizeOf = (i: number) => (fixed !== 0 ? fixed : u32be(buf, zp + 12 + i * 4));

  const chunks: SampleChunk[] = [];
  let sample = 0;
  for (let c = 0; c < offsets.length; c++) {
    let perChunk = 0;
    let descIdx = 1;
    for (let r = 0; r < runs; r++) {
      const first = u32be(buf, sp + 8 + r * 12);
      if (first <= c + 1) {
        perChunk = u32be(buf, sp + 8 + r * 12 + 4);
        descIdx = u32be(buf, sp + 8 + r * 12 + 8);
      } else break;
    }
    const firstSampleIndex = sample;
    const sampleSizes: number[] = [];
    for (let k = 0; k < perChunk && sample < sampleCount; k++) sampleSizes.push(sizeOf(sample++));
    chunks.push({ offset: offsets[c]!, sampleDescriptionIndex: descIdx, firstSampleIndex, sampleSizes });
  }
  return { chunks, sampleCount, fixedSampleSize: fixed };
}

/** Byte ranges [start, end) of every chunk of a track, in original file offsets. */
export function chunkRanges(buf: Uint8Array, stbl: Box): { start: number; end: number }[] {
  const { chunks } = trackSampleChunks(buf, stbl);
  return chunks.map((c) => {
    let len = 0;
    for (const s of c.sampleSizes) len += s;
    return { start: c.offset, end: c.offset + len };
  });
}

function buildUpdatedStsz(
  buf: Uint8Array,
  stsz: Box,
  sampleCount: number,
  fixedSampleSize: number,
  updatedSizes: Map<number, number>,
): Uint8Array {
  const zp = stsz.start + stsz.header;
  const totalSize = 8 + 12 + sampleCount * 4;
  if (totalSize > 0xffffffff) fail("stsz too large");
  const out = new Uint8Array(totalSize);
  setU32be(out, 0, totalSize);
  out[4] = 0x73; // 's'
  out[5] = 0x74; // 't'
  out[6] = 0x73; // 's'
  out[7] = 0x7a; // 'z'
  out.set(buf.subarray(zp, zp + 4), 8); // version + flags
  setU32be(out, 12, 0); // variable sample_size = 0
  setU32be(out, 16, sampleCount);
  for (let i = 0; i < sampleCount; i++) {
    const orig = fixedSampleSize !== 0 ? fixedSampleSize : u32be(buf, zp + 12 + i * 4);
    setU32be(out, 20 + i * 4, updatedSizes.get(i) ?? orig);
  }
  return out;
}

function buildMdatHeader(headerLen: number, totalSize: number): Uint8Array {
  if (headerLen === 16) {
    const h = new Uint8Array(16);
    setU32be(h, 0, 1);
    h[4] = 0x6d; // 'm'
    h[5] = 0x64; // 'd'
    h[6] = 0x61; // 'a'
    h[7] = 0x74; // 't'
    setU64be(h, 8, totalSize);
    return h;
  }
  if (totalSize > 0xffffffff) fail("mdat too large for 32-bit header");
  const h = new Uint8Array(8);
  setU32be(h, 0, totalSize);
  h[4] = 0x6d;
  h[5] = 0x64;
  h[6] = 0x61;
  h[7] = 0x74;
  return h;
}

interface SampleMod {
  origStart: number;
  origEnd: number;
  newBytes: Uint8Array;
}

interface MdatPlan {
  mods: SampleMod[];
  prefixRemoved: number[];
  newSize: number;
}

function buildMdatPlan(mdat: TopBox, mods: SampleMod[]): MdatPlan {
  mods.sort((a, b) => a.origStart - b.origStart);
  const prefixRemoved = [0];
  let totalRemoved = 0;
  for (let i = 0; i < mods.length; i++) {
    const cur = mods[i]!;
    if (i > 0 && mods[i - 1]!.origEnd > cur.origStart) fail("overlapping video samples");
    const origLen = cur.origEnd - cur.origStart;
    if (cur.newBytes.length > origLen) fail("stripped sample grew");
    totalRemoved += origLen - cur.newBytes.length;
    prefixRemoved.push(totalRemoved);
  }
  return { mods, prefixRemoved, newSize: mdat.size - totalRemoved };
}

function removedBeforeOffset(plan: MdatPlan, offset: number): number {
  const { mods, prefixRemoved } = plan;
  let lo = 0;
  let hi = mods.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (mods[mid]!.origEnd <= offset) lo = mid + 1;
    else hi = mid;
  }
  if (lo < mods.length && mods[lo]!.origStart < offset) {
    fail("chunk offset inside modified video sample");
  }
  return prefixRemoved[lo]!;
}

interface Rewrite {
  bytes: Uint8Array;
  /** Positions in `bytes` of stco/co64 boxes to patch once the layout is known. */
  offsetTables: { at: number; box: Box; wide: boolean }[];
  dropped: { start: number; end: number }[];
}

function rewriteMoov(buf: Uint8Array, moov: Box, replacements: Map<Box, Uint8Array>): Rewrite {
  const offsetTables: Rewrite["offsetTables"] = [];
  const dropped: Rewrite["dropped"] = [];
  const sizeOf = (box: Box): number => {
    const rep = replacements.get(box);
    if (rep) return rep.length;
    if (!box.children) return box.size;
    return 8 + box.children.filter((c) => keep(c)).reduce((n, c) => n + sizeOf(c), 0);
  };
  const keep = (box: Box): boolean => {
    if (MP4_DROP.has(box.type)) return false;
    if (box.type === "trak") {
      const h = handlerType(buf, box);
      if (!h) fail("track without handler");
      if (!MP4_KEEP_HANDLERS.has(h)) return false;
    }
    return true;
  };

  // Collect sample bytes of dropped (non audio/video) tracks so they can be blanked.
  for (const t of moov.children ?? []) {
    if (t.type !== "trak") continue;
    const h = handlerType(buf, t);
    if (!h) fail("track without handler");
    if (MP4_KEEP_HANDLERS.has(h)) continue;
    const stbl = findChild(t, "mdia", "minf", "stbl");
    if (stbl) dropped.push(...chunkRanges(buf, stbl));
  }

  const total = sizeOf(moov);
  if (total > 0xffffffff) fail("moov too large");
  const out = new Uint8Array(total);
  const write = (box: Box, at: number): number => {
    const rep = replacements.get(box);
    if (rep) {
      out.set(rep, at);
      return rep.length;
    }
    if (!box.children) {
      out.set(buf.subarray(box.start, box.start + box.size), at);
      if (MP4_TIMED.has(box.type)) zeroTimes(out, at, box, buf);
      if (box.type === "hdlr") zeroHdlrName(out, at, box);
      if (box.type === "stco" || box.type === "co64") offsetTables.push({ at, box, wide: box.type === "co64" });
      return box.size;
    }
    const size = sizeOf(box);
    setU32be(out, at, size);
    out.set(buf.subarray(box.start + 4, box.start + 8), at + 4);
    let pos = at + 8;
    for (const c of box.children) if (keep(c)) pos += write(c, pos);
    return size;
  };
  write(moov, 0);
  return { bytes: out, offsetTables, dropped };
}

/** Builds the sanitized view of an MP4 file. Throws MetadataStripError when it cannot. */
export async function sanitizeMp4(file: RandomAccessFile): Promise<SegmentedFile> {
  const { boxes } = await walkTopLevel(file);
  for (const b of boxes) {
    if (!TOP_KEEP.has(b.type) && !TOP_DROP.has(b.type)) fail(`unsupported top-level box ${b.type}`);
  }
  const ftyps = boxes.filter((b) => b.type === "ftyp");
  const moovs = boxes.filter((b) => b.type === "moov");
  const mdats = boxes.filter((b) => b.type === "mdat");
  if (ftyps.length !== 1 || moovs.length !== 1 || mdats.length === 0) fail("expected one ftyp, one moov and media data");
  const moovBox = moovs[0]!;
  if (moovBox.size > MP4_MAX_MOOV_BYTES) fail("moov too large");
  const moovBuf = await file.read(moovBox.start, moovBox.size);
  const [moov] = parseBoxes(moovBuf, 0, moovBuf.length);
  if (!moov || moov.type !== "moov") fail("bad moov");
  if (findChild(moov, "mvex")) fail("fragmented MP4 is not supported");
  const tracks = (moov.children ?? []).filter((c) => c.type === "trak");
  if (!tracks.some((t) => MP4_KEEP_HANDLERS.has(handlerType(moovBuf, t) ?? ""))) fail("no audio or video track");

  const replacements = new Map<Box, Uint8Array>();
  const mdatMods = new Map<TopBox, SampleMod[]>();
  for (const m of mdats) mdatMods.set(m, []);

  // Sanitize video stsd (compressorname + codec config SEI) and scan H.264/HEVC samples for SEI type 5.
  for (const t of tracks) {
    if (handlerType(moovBuf, t) !== "vide") continue;
    const stbl = findChild(t, "mdia", "minf", "stbl");
    if (!stbl) continue;
    const stsd = findChild(stbl, "stsd");
    if (!stsd) continue;

    const stsdRes = sanitizeVideoStsd(moovBuf, stsd);
    if (stsdRes.modified) replacements.set(stsd, stsdRes.bytes);
    if (stsdRes.entries.size === 0) continue;

    const { chunks, sampleCount, fixedSampleSize } = trackSampleChunks(moovBuf, stbl);
    const updatedSizes = new Map<number, number>();

    for (const chunk of chunks) {
      const cfg = stsdRes.entries.get(chunk.sampleDescriptionIndex);
      if (!cfg) continue;
      let chunkLen = 0;
      for (const s of chunk.sampleSizes) chunkLen += s;
      if (chunkLen === 0) continue;

      const mdat = mdats.find(
        (d) => chunk.offset >= d.start + d.header && chunk.offset + chunkLen <= d.start + d.size,
      );
      if (!mdat) fail("video chunk outside media data");

      const chunkBytes = await file.read(chunk.offset, chunkLen);
      if (chunkBytes.length !== chunkLen) fail("truncated video chunk");

      let sOff = 0;
      for (let k = 0; k < chunk.sampleSizes.length; k++) {
        const sLen = chunk.sampleSizes[k]!;
        const sampleBytes = chunkBytes.subarray(sOff, sOff + sLen);
        const res = stripVideoSampleSei(sampleBytes, cfg.codec, cfg.nalLengthSize);
        if (res.modified) {
          const origStart = chunk.offset + sOff;
          mdatMods.get(mdat)!.push({ origStart, origEnd: origStart + sLen, newBytes: res.data });
          updatedSizes.set(chunk.firstSampleIndex + k, res.data.length);
        }
        sOff += sLen;
      }
    }

    if (updatedSizes.size > 0) {
      const stsz = findChild(stbl, "stsz")!;
      replacements.set(stsz, buildUpdatedStsz(moovBuf, stsz, sampleCount, fixedSampleSize, updatedSizes));
    }
  }

  const mdatPlans = new Map<TopBox, MdatPlan>();
  for (const m of mdats) mdatPlans.set(m, buildMdatPlan(m, mdatMods.get(m)!));

  const rw = rewriteMoov(moovBuf, moov, replacements);

  // Output layout: ftyp, moov, mdat(s) in their original order.
  const kept = boxes.filter((b) => TOP_KEEP.has(b.type));
  const newStart = new Map<TopBox, number>();
  let pos = 0;
  for (const b of kept) {
    newStart.set(b, pos);
    if (b === moovBox) pos += rw.bytes.length;
    else if (b.type === "mdat") pos += mdatPlans.get(b)!.newSize;
    else pos += b.size;
  }

  const relocate = (offset: number): number => {
    const m = mdats.find((d) => offset >= d.start + d.header && offset <= d.start + d.size);
    if (!m) fail("chunk offset outside media data");
    const plan = mdatPlans.get(m)!;
    const removed = plan.mods.length > 0 ? removedBeforeOffset(plan, offset) : 0;
    return offset - m.start - removed + newStart.get(m)!;
  };
  for (const t of rw.offsetTables) {
    const p = t.at + t.box.header;
    const count = u32be(rw.bytes, p + 4);
    for (let i = 0; i < count; i++) {
      if (t.wide) setU64be(rw.bytes, p + 8 + i * 8, relocate(u64be(rw.bytes, p + 8 + i * 8)));
      else {
        const v = relocate(u32be(rw.bytes, p + 8 + i * 4));
        if (v > 0xffffffff) fail("chunk offset overflow");
        setU32be(rw.bytes, p + 8 + i * 4, v);
      }
    }
  }

  const clipZero = (rangeStart: number, rangeEnd: number) =>
    rw.dropped
      .filter((r) => r.end > rangeStart && r.start < rangeEnd)
      .map((r) => ({ start: Math.max(r.start, rangeStart) - rangeStart, end: Math.min(r.end, rangeEnd) - rangeStart }));

  const segments: Segment[] = [];
  for (const b of kept) {
    if (b === moovBox) {
      segments.push({ kind: "bytes", data: rw.bytes });
    } else if (b.type === "ftyp") {
      segments.push({ kind: "bytes", data: await file.read(b.start, b.size) });
    } else {
      const plan = mdatPlans.get(b)!;
      if (plan.mods.length === 0) {
        const zero = rw.dropped
          .filter((r) => r.end > b.start && r.start < b.start + b.size)
          .map((r) => ({ start: Math.max(r.start, b.start + b.header) - b.start, end: Math.min(r.end, b.start + b.size) - b.start }));
        segments.push({ kind: "range", offset: b.start, length: b.size, zero });
      } else {
        segments.push({ kind: "bytes", data: buildMdatHeader(b.header, plan.newSize) });
        let cursor = b.start + b.header;
        const mdatEnd = b.start + b.size;
        for (const mod of plan.mods) {
          if (mod.origStart > cursor) {
            const zero = clipZero(cursor, mod.origStart);
            segments.push({ kind: "range", offset: cursor, length: mod.origStart - cursor, zero: zero.length ? zero : undefined });
          }
          if (mod.newBytes.length > 0) segments.push({ kind: "bytes", data: mod.newBytes });
          cursor = mod.origEnd;
        }
        if (mdatEnd > cursor) {
          const zero = clipZero(cursor, mdatEnd);
          segments.push({ kind: "range", offset: cursor, length: mdatEnd - cursor, zero: zero.length ? zero : undefined });
        }
      }
    }
  }
  return new SegmentedFile(file, segments);
}
