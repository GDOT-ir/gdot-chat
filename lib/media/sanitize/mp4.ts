/**
 * Phase 2 round 7: remove metadata from MP4 / M4A / QuickTime files (voice and video notes)
 * without re-encoding, in JS, the same on every platform:
 *
 * - top level: keep `ftyp`, `moov`, `mdat`; drop `udta`, `meta`, `uuid`, `free`/`skip`/`wide`
 *   and any bytes after the last box (appended trailers);
 * - inside `moov`: drop `udta`, `meta`, `uuid`, `free`/`skip`/`wide` at every level (these hold
 *   location `©xyz`, device make/model, software, dates, XMP);
 * - set creation/modification times in `mvhd`, `tkhd`, `mdhd` to 0;
 * - drop tracks that are not video or audio (timed metadata / location tracks) and blank
 *   their sample bytes inside `mdat`;
 * - fix chunk offsets (`stco`/`co64`) when the boxes before `mdat` shrink.
 *
 * Anything unexpected (fragmented files, unknown top-level boxes, broken sizes) throws
 * MetadataStripError: the send is refused (fail closed). A file that is already clean comes
 * out byte-for-byte identical, so the result is deterministic (resume re-reads the same bytes).
 */
import type { RandomAccessFile } from "../random-access-file";

import { fourcc, setU32be, setU64be, u32be, u64be } from "./bytes";
import { fail } from "./errors";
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

/** Byte ranges [start, end) of every chunk of a track, in original file offsets. */
export function chunkRanges(buf: Uint8Array, stbl: Box): { start: number; end: number }[] {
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
  const ranges: { start: number; end: number }[] = [];
  let sample = 0;
  for (let c = 0; c < offsets.length; c++) {
    let perChunk = 0;
    for (let r = 0; r < runs; r++) {
      const first = u32be(buf, sp + 8 + r * 12);
      if (first <= c + 1) perChunk = u32be(buf, sp + 8 + r * 12 + 4);
      else break;
    }
    let len = 0;
    for (let k = 0; k < perChunk && sample < sampleCount; k++) len += sizeOf(sample++);
    ranges.push({ start: offsets[c]!, end: offsets[c]! + len });
  }
  return ranges;
}

interface Rewrite {
  bytes: Uint8Array;
  /** Positions in `bytes` of stco/co64 boxes to patch once the layout is known. */
  offsetTables: { at: number; box: Box; wide: boolean }[];
  dropped: { start: number; end: number }[];
}

function rewriteMoov(buf: Uint8Array, moov: Box): Rewrite {
  const offsetTables: Rewrite["offsetTables"] = [];
  const dropped: Rewrite["dropped"] = [];
  const sizeOf = (box: Box): number => {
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
    if (!box.children) {
      out.set(buf.subarray(box.start, box.start + box.size), at);
      if (MP4_TIMED.has(box.type)) zeroTimes(out, at, box, buf);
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

  const rw = rewriteMoov(moovBuf, moov);

  // Output layout: ftyp, moov, mdat(s) in their original order.
  const kept = boxes.filter((b) => TOP_KEEP.has(b.type));
  const newStart = new Map<TopBox, number>();
  let pos = 0;
  for (const b of kept) {
    newStart.set(b, pos);
    pos += b === moovBox ? rw.bytes.length : b.size;
  }
  const relocate = (offset: number): number => {
    const m = mdats.find((d) => offset >= d.start + d.header && offset <= d.start + d.size);
    if (!m) fail("chunk offset outside media data");
    return offset - m.start + newStart.get(m)!;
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

  const segments: Segment[] = [];
  for (const b of kept) {
    if (b === moovBox) segments.push({ kind: "bytes", data: rw.bytes });
    else if (b.type === "ftyp") segments.push({ kind: "bytes", data: await file.read(b.start, b.size) });
    else {
      const zero = rw.dropped
        .filter((r) => r.end > b.start && r.start < b.start + b.size)
        .map((r) => ({ start: Math.max(r.start, b.start + b.header) - b.start, end: Math.min(r.end, b.start + b.size) - b.start }));
      segments.push({ kind: "range", offset: b.start, length: b.size, zero });
    }
  }
  return new SegmentedFile(file, segments);
}
