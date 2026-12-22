/**
 * FEAT-10 (Option 3): H.264 (AVC) and HEVC SEI `user_data_unregistered` (payload type 5)
 * stripping + visual `stsd` `compressorname` neutralization and fail-closed auditing.
 *
 * Encoder fingerprints such as "x264 - core 164 ..." or "Lavc..." live in SEI payload type 5
 * (`user_data_unregistered`). Other SEI messages (HDR mastering display, content light level,
 * buffering period, picture timing, recovery point) are preserved byte-for-byte.
 */
import { concatBytes, fourcc, setU32be, u16be, u32be } from "./bytes";
import { fail } from "./errors";

export type VideoCodec = "avc" | "hevc";

export interface VideoTrackEntryConfig {
  /** 1-based sample description index in `stsd`. */
  entryIndex: number;
  codec: VideoCodec;
  nalLengthSize: number;
}

export interface SeiMessage {
  payloadType: number;
  payload: Uint8Array;
}

export interface BoxSlice {
  type: string;
  start: number;
  header: number;
  size: number;
}

export const SEI_USER_DATA_UNREGISTERED = 5;

const AVC_SAMPLE_TYPES = new Set(["avc1", "avc3"]);
const HEVC_SAMPLE_TYPES = new Set(["hvc1", "hev1"]);

/** Fixed payload bytes of ISO 14496-12 VisualSampleEntry before child boxes: 8 (SampleEntry) + 70. */
const VISUAL_ENTRY_FIXED_PAYLOAD = 78;
/** Offset of the 32-byte `compressorname` field from the start of VisualSampleEntry payload. */
const COMPRESSORNAME_PAYLOAD_OFFSET = 42;
const COMPRESSORNAME_LENGTH = 32;

function setU16be(b: Uint8Array, o: number, v: number): void {
  b[o] = (v >>> 8) & 0xff;
  b[o + 1] = v & 0xff;
}

function isAllZero(b: Uint8Array, from: number, to = b.length): boolean {
  for (let i = from; i < to; i++) if (b[i] !== 0) return false;
  return true;
}

/** Removes RBSP emulation-prevention bytes (`0x00 0x00 0x03` → `0x00 0x00`). */
export function removeEmulationPrevention(nalPayload: Uint8Array): Uint8Array {
  const out: number[] = [];
  let i = 0;
  while (i < nalPayload.length) {
    if (
      i + 2 < nalPayload.length &&
      nalPayload[i] === 0x00 &&
      nalPayload[i + 1] === 0x00 &&
      nalPayload[i + 2] === 0x03
    ) {
      out.push(0x00, 0x00);
      i += 3;
    } else {
      out.push(nalPayload[i]!);
      i++;
    }
  }
  return new Uint8Array(out);
}

/** Inserts RBSP emulation-prevention bytes (`0x00 0x00 0x00..0x03` → `0x00 0x00 0x03 ...`). */
export function addEmulationPrevention(rbsp: Uint8Array): Uint8Array {
  const out: number[] = [];
  let zeros = 0;
  for (let i = 0; i < rbsp.length; i++) {
    const v = rbsp[i]!;
    if (zeros === 2 && v <= 0x03) {
      out.push(0x03);
      zeros = 0;
    }
    out.push(v);
    zeros = v === 0x00 ? zeros + 1 : 0;
  }
  return new Uint8Array(out);
}

/** Parses one or more `sei_message()` entries from an SEI RBSP. Throws MetadataStripError if malformed. */
export function parseSeiMessages(rbsp: Uint8Array): SeiMessage[] {
  const messages: SeiMessage[] = [];
  let pos = 0;
  while (pos < rbsp.length) {
    // rbsp_trailing_bits(): 0x80 followed only by optional 0x00 cabac_zero_word padding.
    if (rbsp[pos] === 0x80 && isAllZero(rbsp, pos + 1)) break;

    let payloadType = 0;
    while (pos < rbsp.length && rbsp[pos] === 0xff) {
      payloadType += 255;
      pos++;
    }
    if (pos >= rbsp.length) fail("truncated SEI payloadType");
    payloadType += rbsp[pos++]!;

    let payloadSize = 0;
    while (pos < rbsp.length && rbsp[pos] === 0xff) {
      payloadSize += 255;
      pos++;
    }
    if (pos >= rbsp.length) fail("truncated SEI payloadSize");
    payloadSize += rbsp[pos++]!;

    if (pos + payloadSize > rbsp.length) fail("truncated SEI payload");
    messages.push({ payloadType, payload: rbsp.subarray(pos, pos + payloadSize) });
    pos += payloadSize;
  }
  return messages;
}

/** Encodes SEI messages back into an RBSP with trailing `0x80` stop bit. */
export function encodeSeiMessages(messages: SeiMessage[]): Uint8Array {
  const out: number[] = [];
  for (const m of messages) {
    let t = m.payloadType;
    while (t >= 255) {
      out.push(0xff);
      t -= 255;
    }
    out.push(t);
    let s = m.payload.length;
    while (s >= 255) {
      out.push(0xff);
      s -= 255;
    }
    out.push(s);
    for (let i = 0; i < m.payload.length; i++) out.push(m.payload[i]!);
  }
  out.push(0x80);
  return new Uint8Array(out);
}

function isSeiNal(codec: VideoCodec, nal: Uint8Array): boolean {
  if (codec === "avc") return nal.length >= 1 && (nal[0]! & 0x1f) === 6;
  if (nal.length < 2) return false;
  const nalType = (nal[0]! >>> 1) & 0x3f;
  return nalType === 39 || nalType === 40;
}

/**
 * Strips SEI payload type 5 (`user_data_unregistered`) from a single SEI NAL unit.
 * - If no type-5 message is present: returns `{ modified: false, nal }`.
 * - If ONLY type-5 messages are present: returns `{ modified: true, nal: null }` (drop entire NAL).
 * - If mixed with other SEI messages: removes only type-5 and re-encodes the rest with valid RBSP escaping.
 */
export function stripSeiNal(codec: VideoCodec, nal: Uint8Array): { modified: boolean; nal: Uint8Array | null } {
  const headerLen = codec === "avc" ? 1 : 2;
  if (nal.length < headerLen) fail("truncated SEI NAL unit");
  const rbsp = removeEmulationPrevention(nal.subarray(headerLen));
  const messages = parseSeiMessages(rbsp);
  const kept = messages.filter((m) => m.payloadType !== SEI_USER_DATA_UNREGISTERED);
  if (kept.length === messages.length) return { modified: false, nal };
  if (kept.length === 0) return { modified: true, nal: null };
  const newPayload = addEmulationPrevention(encodeSeiMessages(kept));
  const rebuilt = new Uint8Array(headerLen + newPayload.length);
  rebuilt.set(nal.subarray(0, headerLen), 0);
  rebuilt.set(newPayload, headerLen);
  return { modified: true, nal: rebuilt };
}

/** Returns true if an SEI NAL unit contains any payload type 5 message. Throws if SEI is malformed. */
export function hasSeiType5InNal(codec: VideoCodec, nal: Uint8Array): boolean {
  const headerLen = codec === "avc" ? 1 : 2;
  if (nal.length < headerLen) fail("truncated SEI NAL unit");
  const rbsp = removeEmulationPrevention(nal.subarray(headerLen));
  const messages = parseSeiMessages(rbsp);
  return messages.some((m) => m.payloadType === SEI_USER_DATA_UNREGISTERED);
}

function readNalLength(sample: Uint8Array, pos: number, nalLengthSize: number): number {
  if (nalLengthSize === 4) return u32be(sample, pos);
  if (nalLengthSize === 2) return u16be(sample, pos);
  if (nalLengthSize === 1) return sample[pos]!;
  fail("unsupported NAL length size");
}

function writeNalLength(out: Uint8Array, pos: number, nalLengthSize: number, len: number): void {
  if (nalLengthSize === 4) {
    if (len > 0xffffffff) fail("NAL length overflow");
    setU32be(out, pos, len);
  } else if (nalLengthSize === 2) {
    if (len > 0xffff) fail("NAL length overflow");
    setU16be(out, pos, len);
  } else if (nalLengthSize === 1) {
    if (len > 0xff) fail("NAL length overflow");
    out[pos] = len;
  } else {
    fail("unsupported NAL length size");
  }
}

/**
 * Strips SEI payload type 5 messages from a length-prefixed H.264/HEVC video sample.
 * Fast path: returns `{ modified: false, data: sample }` with zero copies when no type-5 SEI is present.
 */
export function stripVideoSampleSei(
  sample: Uint8Array,
  codec: VideoCodec,
  nalLengthSize: number,
): { modified: boolean; data: Uint8Array } {
  let pos = 0;
  let modified = false;
  let parts: Uint8Array[] | null = null;

  while (pos < sample.length) {
    if (pos + nalLengthSize > sample.length) fail("truncated NAL length prefix");
    const nalLen = readNalLength(sample, pos, nalLengthSize);
    const nalStart = pos + nalLengthSize;
    const nalEnd = nalStart + nalLen;
    if (nalEnd > sample.length) fail("truncated NAL unit in video sample");

    const nal = sample.subarray(nalStart, nalEnd);
    if (nalLen > 0 && isSeiNal(codec, nal)) {
      const res = stripSeiNal(codec, nal);
      if (res.modified) {
        if (!modified) {
          modified = true;
          parts = pos > 0 ? [sample.subarray(0, pos)] : [];
        }
        if (res.nal !== null) {
          const prefix = new Uint8Array(nalLengthSize);
          writeNalLength(prefix, 0, nalLengthSize, res.nal.length);
          parts!.push(prefix, res.nal);
        }
        pos = nalEnd;
        continue;
      }
    }

    if (modified) parts!.push(sample.subarray(pos, nalEnd));
    pos = nalEnd;
  }

  return modified ? { modified: true, data: concatBytes(parts!) } : { modified: false, data: sample };
}

/** Audits a single H.264/HEVC video sample for remaining SEI payload type 5 or malformed NALs. */
export function auditVideoSampleSei(
  sample: Uint8Array,
  codec: VideoCodec,
  nalLengthSize: number,
): string | null {
  let pos = 0;
  while (pos < sample.length) {
    if (pos + nalLengthSize > sample.length) return "truncated NAL length prefix";
    const nalLen = readNalLength(sample, pos, nalLengthSize);
    const nalStart = pos + nalLengthSize;
    const nalEnd = nalStart + nalLen;
    if (nalEnd > sample.length) return "truncated NAL unit in video sample";
    const nal = sample.subarray(nalStart, nalEnd);
    if (nalLen > 0 && isSeiNal(codec, nal)) {
      try {
        if (hasSeiType5InNal(codec, nal)) return "video sample has SEI user_data_unregistered";
      } catch {
        return "malformed SEI NAL unit in video sample";
      }
    }
    pos = nalEnd;
  }
  return null;
}

function parseChildBoxes(buf: Uint8Array, from: number, to: number): BoxSlice[] {
  const out: BoxSlice[] = [];
  let pos = from;
  while (pos < to) {
    if (to - pos < 8) fail("truncated child box in stsd");
    let size = u32be(buf, pos);
    const type = fourcc(buf, pos + 4);
    let header = 8;
    if (size === 1) {
      if (to - pos < 16) fail("truncated 64-bit child box in stsd");
      const hi = u32be(buf, pos + 8);
      const lo = u32be(buf, pos + 12);
      size = hi * 2 ** 32 + lo;
      header = 16;
    } else if (size === 0) {
      size = to - pos;
    }
    if (size < header || pos + size > to) fail(`bad child box size (${type}) in stsd`);
    out.push({ type, start: pos, header, size });
    pos += size;
  }
  return out;
}

function wrapBox(type: string, payload: Uint8Array): Uint8Array {
  const size = 8 + payload.length;
  if (size > 0xffffffff) fail(`box ${type} too large`);
  const out = new Uint8Array(size);
  setU32be(out, 0, size);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i) & 0xff;
  out.set(payload, 8);
  return out;
}

function processAvcC(payload: Uint8Array): { nalLengthSize: number; modified: boolean; payload: Uint8Array; hasType5: boolean } {
  if (payload.length < 7) fail("truncated avcC");
  const nalLengthSize = (payload[4]! & 0x03) + 1;
  if (nalLengthSize !== 1 && nalLengthSize !== 2 && nalLengthSize !== 4) fail("invalid avcC NAL length size");

  let pos = 5;
  const numSps = payload[pos++]! & 0x1f;
  const spsList: Uint8Array[] = [];
  let modified = false;
  let hasType5 = false;

  for (let i = 0; i < numSps; i++) {
    if (pos + 2 > payload.length) fail("truncated avcC SPS");
    const len = u16be(payload, pos);
    pos += 2;
    if (pos + len > payload.length) fail("truncated avcC SPS bytes");
    const nal = payload.subarray(pos, pos + len);
    pos += len;
    if (len > 0 && isSeiNal("avc", nal)) {
      const res = stripSeiNal("avc", nal);
      if (res.modified) {
        modified = true;
        hasType5 = true;
        if (res.nal !== null) spsList.push(res.nal);
        continue;
      }
    }
    spsList.push(nal);
  }

  if (pos >= payload.length) fail("truncated avcC PPS count");
  const numPps = payload[pos++]!;
  const ppsList: Uint8Array[] = [];
  for (let i = 0; i < numPps; i++) {
    if (pos + 2 > payload.length) fail("truncated avcC PPS");
    const len = u16be(payload, pos);
    pos += 2;
    if (pos + len > payload.length) fail("truncated avcC PPS bytes");
    const nal = payload.subarray(pos, pos + len);
    pos += len;
    if (len > 0 && isSeiNal("avc", nal)) {
      const res = stripSeiNal("avc", nal);
      if (res.modified) {
        modified = true;
        hasType5 = true;
        if (res.nal !== null) ppsList.push(res.nal);
        continue;
      }
    }
    ppsList.push(nal);
  }

  if (!modified) return { nalLengthSize, modified: false, payload, hasType5 };

  const tail = payload.subarray(pos);
  const parts: Uint8Array[] = [
    payload.subarray(0, 5),
    new Uint8Array([(payload[5]! & 0xe0) | (spsList.length & 0x1f)]),
  ];
  for (const nal of spsList) {
    const hdr = new Uint8Array(2);
    setU16be(hdr, 0, nal.length);
    parts.push(hdr, nal);
  }
  parts.push(new Uint8Array([ppsList.length & 0xff]));
  for (const nal of ppsList) {
    const hdr = new Uint8Array(2);
    setU16be(hdr, 0, nal.length);
    parts.push(hdr, nal);
  }
  if (tail.length > 0) parts.push(tail);
  return { nalLengthSize, modified: true, payload: concatBytes(parts), hasType5 };
}

function processHvcC(payload: Uint8Array): { nalLengthSize: number; modified: boolean; payload: Uint8Array; hasType5: boolean } {
  if (payload.length < 23) fail("truncated hvcC");
  const nalLengthSize = (payload[21]! & 0x03) + 1;
  if (nalLengthSize !== 1 && nalLengthSize !== 2 && nalLengthSize !== 4) fail("invalid hvcC NAL length size");

  const numArrays = payload[22]!;
  let pos = 23;
  let modified = false;
  let hasType5 = false;
  const keptArrays: { headerByte: number; nalus: Uint8Array[] }[] = [];

  for (let a = 0; a < numArrays; a++) {
    if (pos + 3 > payload.length) fail("truncated hvcC array header");
    const headerByte = payload[pos++]!;
    const nalType = headerByte & 0x3f;
    const numNalus = u16be(payload, pos);
    pos += 2;
    const nalus: Uint8Array[] = [];

    for (let i = 0; i < numNalus; i++) {
      if (pos + 2 > payload.length) fail("truncated hvcC NALU length");
      const len = u16be(payload, pos);
      pos += 2;
      if (pos + len > payload.length) fail("truncated hvcC NALU bytes");
      const nal = payload.subarray(pos, pos + len);
      pos += len;

      if (nalType === 39 || nalType === 40) {
        const res = stripSeiNal("hevc", nal);
        if (res.modified) {
          modified = true;
          hasType5 = true;
          if (res.nal !== null) nalus.push(res.nal);
          continue;
        }
      }
      nalus.push(nal);
    }

    if (nalus.length > 0 || (nalType !== 39 && nalType !== 40)) {
      keptArrays.push({ headerByte, nalus });
    }
  }

  if (!modified) return { nalLengthSize, modified: false, payload, hasType5 };

  const parts: Uint8Array[] = [payload.subarray(0, 22), new Uint8Array([keptArrays.length & 0xff])];
  for (const arr of keptArrays) {
    const hdr = new Uint8Array(3);
    hdr[0] = arr.headerByte;
    setU16be(hdr, 1, arr.nalus.length);
    parts.push(hdr);
    for (const nal of arr.nalus) {
      const lenHdr = new Uint8Array(2);
      setU16be(lenHdr, 0, nal.length);
      parts.push(lenHdr, nal);
    }
  }
  return { nalLengthSize, modified: true, payload: concatBytes(parts), hasType5 };
}

/**
 * Sanitizes a video track's `stsd` box:
 * - Zero-fills the 32-byte `compressorname` in every visual sample entry.
 * - Extracts H.264 (`avcC`) and HEVC (`hvcC`) `nalLengthSize` and strips any SEI type-5 in codec config boxes.
 */
export function sanitizeVideoStsd(
  buf: Uint8Array,
  stsd: BoxSlice,
): { modified: boolean; bytes: Uint8Array; entries: Map<number, VideoTrackEntryConfig> } {
  const p = stsd.start + stsd.header;
  if (stsd.size < stsd.header + 8) fail("truncated stsd");
  const entryCount = u32be(buf, p + 4);
  const entryBoxes = parseChildBoxes(buf, p + 8, stsd.start + stsd.size);
  if (entryBoxes.length < entryCount) fail("stsd entry_count exceeds boxes");

  const entries = new Map<number, VideoTrackEntryConfig>();
  let anyModified = false;
  const rebuiltEntries: Uint8Array[] = [];

  for (let i = 0; i < entryBoxes.length; i++) {
    const eb = entryBoxes[i]!;
    const entryIndex = i + 1;
    const isAvc = AVC_SAMPLE_TYPES.has(eb.type);
    const isHevc = HEVC_SAMPLE_TYPES.has(eb.type);

    if (eb.size < eb.header + VISUAL_ENTRY_FIXED_PAYLOAD) {
      if (isAvc || isHevc) fail(`truncated visual sample entry (${eb.type})`);
      rebuiltEntries.push(buf.subarray(eb.start, eb.start + eb.size));
      continue;
    }

    const compStart = eb.start + eb.header + COMPRESSORNAME_PAYLOAD_OFFSET;
    const compEnd = compStart + COMPRESSORNAME_LENGTH;
    const compDirty = !isAllZero(buf, compStart, compEnd);

    const childrenStart = eb.start + eb.header + VISUAL_ENTRY_FIXED_PAYLOAD;
    const children = parseChildBoxes(buf, childrenStart, eb.start + eb.size);
    let childModified = false;
    let foundConfig = false;
    const rebuiltChildren: Uint8Array[] = [];

    for (const cb of children) {
      if (isAvc && cb.type === "avcC") {
        foundConfig = true;
        const res = processAvcC(buf.subarray(cb.start + cb.header, cb.start + cb.size));
        entries.set(entryIndex, { entryIndex, codec: "avc", nalLengthSize: res.nalLengthSize });
        if (res.modified) {
          childModified = true;
          rebuiltChildren.push(wrapBox("avcC", res.payload));
        } else {
          rebuiltChildren.push(buf.subarray(cb.start, cb.start + cb.size));
        }
      } else if (isHevc && cb.type === "hvcC") {
        foundConfig = true;
        const res = processHvcC(buf.subarray(cb.start + cb.header, cb.start + cb.size));
        entries.set(entryIndex, { entryIndex, codec: "hevc", nalLengthSize: res.nalLengthSize });
        if (res.modified) {
          childModified = true;
          rebuiltChildren.push(wrapBox("hvcC", res.payload));
        } else {
          rebuiltChildren.push(buf.subarray(cb.start, cb.start + cb.size));
        }
      } else {
        rebuiltChildren.push(buf.subarray(cb.start, cb.start + cb.size));
      }
    }

    if ((isAvc || isHevc) && !foundConfig) fail(`missing codec config box in ${eb.type}`);

    if (!compDirty && !childModified) {
      rebuiltEntries.push(buf.subarray(eb.start, eb.start + eb.size));
    } else {
      anyModified = true;
      const fixedPayload = new Uint8Array(buf.subarray(eb.start + eb.header, childrenStart));
      fixedPayload.fill(0, COMPRESSORNAME_PAYLOAD_OFFSET, COMPRESSORNAME_PAYLOAD_OFFSET + COMPRESSORNAME_LENGTH);
      const entryPayload = concatBytes([fixedPayload, ...rebuiltChildren]);
      rebuiltEntries.push(wrapBox(eb.type, entryPayload));
    }
  }

  if (!anyModified) {
    return { modified: false, bytes: buf.subarray(stsd.start, stsd.start + stsd.size), entries };
  }

  const stsdHeader = buf.subarray(p, p + 8); // version/flags + entry_count
  return { modified: true, bytes: wrapBox("stsd", concatBytes([stsdHeader, ...rebuiltEntries])), entries };
}

/**
 * Audits a video track's `stsd` box for non-zero `compressorname` and SEI type-5 in `avcC`/`hvcC`.
 * Returns any problems found plus the parsed H.264/HEVC entry configs for sample auditing.
 */
export function auditVideoStsd(
  buf: Uint8Array,
  stsd: BoxSlice,
): { problems: string[]; entries: Map<number, VideoTrackEntryConfig> } {
  const problems: string[] = [];
  const entries = new Map<number, VideoTrackEntryConfig>();
  const p = stsd.start + stsd.header;
  if (stsd.size < stsd.header + 8) return { problems: ["truncated stsd"], entries };

  let entryBoxes: BoxSlice[];
  try {
    entryBoxes = parseChildBoxes(buf, p + 8, stsd.start + stsd.size);
  } catch {
    return { problems: ["bad stsd entries"], entries };
  }

  for (let i = 0; i < entryBoxes.length; i++) {
    const eb = entryBoxes[i]!;
    const entryIndex = i + 1;
    const isAvc = AVC_SAMPLE_TYPES.has(eb.type);
    const isHevc = HEVC_SAMPLE_TYPES.has(eb.type);

    if (eb.size < eb.header + VISUAL_ENTRY_FIXED_PAYLOAD) {
      if (isAvc || isHevc) problems.push(`truncated ${eb.type}`);
      continue;
    }

    const compStart = eb.start + eb.header + COMPRESSORNAME_PAYLOAD_OFFSET;
    if (!isAllZero(buf, compStart, compStart + COMPRESSORNAME_LENGTH)) {
      problems.push("stsd has compressorname");
    }

    let children: BoxSlice[];
    try {
      children = parseChildBoxes(buf, eb.start + eb.header + VISUAL_ENTRY_FIXED_PAYLOAD, eb.start + eb.size);
    } catch {
      problems.push(`bad ${eb.type} child boxes`);
      continue;
    }

    let foundConfig = false;
    for (const cb of children) {
      if (isAvc && cb.type === "avcC") {
        foundConfig = true;
        try {
          const res = processAvcC(buf.subarray(cb.start + cb.header, cb.start + cb.size));
          entries.set(entryIndex, { entryIndex, codec: "avc", nalLengthSize: res.nalLengthSize });
          if (res.hasType5) problems.push("codec config has SEI user_data_unregistered");
        } catch {
          problems.push("bad avcC");
        }
      } else if (isHevc && cb.type === "hvcC") {
        foundConfig = true;
        try {
          const res = processHvcC(buf.subarray(cb.start + cb.header, cb.start + cb.size));
          entries.set(entryIndex, { entryIndex, codec: "hevc", nalLengthSize: res.nalLengthSize });
          if (res.hasType5) problems.push("codec config has SEI user_data_unregistered");
        } catch {
          problems.push("bad hvcC");
        }
      }
    }
    if ((isAvc || isHevc) && !foundConfig) problems.push(`missing codec config in ${eb.type}`);
  }

  return { problems, entries };
}
