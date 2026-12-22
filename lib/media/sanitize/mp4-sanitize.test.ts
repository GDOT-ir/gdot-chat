/**
 * FEAT-10 (Option 3) tests:
 * - MP4 hdlr (mdia/hdlr + minf/hdlr) handler name zero-fill & audit
 * - Visual stsd 32-byte compressorname zero-fill & audit
 * - H.264 (AVC) and HEVC SEI payload type 5 (user_data_unregistered) stripping in mdat & hvcC,
 *   preserving non-type-5 SEI messages (e.g. HDR) with valid RBSP emulation-prevention bytes,
 *   and rebuilding mdat / stsz / stco / co64 across moov-first, mdat-first, co64, and fixed stsz.
 */
import { describe, expect, it } from "vitest";

import { MemoryRandomAccessFile } from "@/lib/media/random-access-file";
import { box, patternBytes } from "@/lib/test/media-fixtures";

import { auditMp4 } from "./audit-mp4";
import { concatBytes, latin1, setU32be, u32be } from "./bytes";
import { MetadataStripError } from "./errors";
import { chunkOffsets, findChild, handlerType, parseBoxes, sanitizeMp4, walkTopLevel } from "./mp4";
import {
  addEmulationPrevention,
  encodeSeiMessages,
  parseSeiMessages,
  removeEmulationPrevention,
  stripSeiNal,
  stripVideoSampleSei,
} from "./mp4-sei";
import { readAll } from "./segmented-file";

const enc = new TextEncoder();

function u16(v: number): Uint8Array {
  return new Uint8Array([(v >>> 8) & 0xff, v & 0xff]);
}
function u32(v: number): Uint8Array {
  return new Uint8Array([(v >>> 24) & 0xff, (v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff]);
}
function full(type: string, version: number, flags: number, ...body: (Uint8Array | string)[]): Uint8Array {
  const parts = body.map((p) => (typeof p === "string" ? enc.encode(p) : p));
  return box(type, new Uint8Array([version, (flags >> 16) & 0xff, (flags >> 8) & 0xff, flags & 0xff]), ...parts);
}
function lengthPrefixed(nal: Uint8Array, nalLengthSize = 4): Uint8Array {
  const hdr = new Uint8Array(nalLengthSize);
  if (nalLengthSize === 4) setU32be(hdr, 0, nal.length);
  else if (nalLengthSize === 2) {
    hdr[0] = (nal.length >>> 8) & 0xff;
    hdr[1] = nal.length & 0xff;
  } else hdr[0] = nal.length & 0xff;
  return concatBytes([hdr, nal]);
}

function makeAvcSeiNal(messages: { payloadType: number; payload: Uint8Array }[]): Uint8Array {
  const rbsp = encodeSeiMessages(messages);
  return concatBytes([new Uint8Array([0x06]), addEmulationPrevention(rbsp)]);
}

function makeHevcSeiNal(
  nalType: 39 | 40,
  messages: { payloadType: number; payload: Uint8Array }[],
): Uint8Array {
  const rbsp = encodeSeiMessages(messages);
  const hdr = new Uint8Array([(nalType << 1) & 0x7e, 0x01]);
  return concatBytes([hdr, addEmulationPrevention(rbsp)]);
}

function makeVisualSampleEntry(
  type: "avc1" | "hvc1",
  compressorName: string,
  configBox: Uint8Array,
): Uint8Array {
  const fixed = new Uint8Array(78);
  // width=640, height=360
  fixed[24] = 0x02;
  fixed[25] = 0x80;
  fixed[26] = 0x01;
  fixed[27] = 0x68;
  // compressorname at payload offset 42..74 (Pascal string: length byte + ASCII)
  const nameBytes = enc.encode(compressorName.slice(0, 31));
  fixed[42] = nameBytes.length;
  fixed.set(nameBytes, 43);
  // depth = 24, pre_defined = -1
  fixed[74] = 0x00;
  fixed[75] = 0x18;
  fixed[76] = 0xff;
  fixed[77] = 0xff;
  return box(type, fixed, configBox);
}

function makeAvcC(nalLengthSize = 4): Uint8Array {
  const sps = new Uint8Array([0x67, 0x64, 0x00, 0x1f]);
  const pps = new Uint8Array([0x68, 0xeb, 0xe3, 0xcb]);
  return box(
    "avcC",
    new Uint8Array([1, 0x64, 0x00, 0x1f, 0xfc | ((nalLengthSize - 1) & 0x03), 0xe1]),
    u16(sps.length),
    sps,
    new Uint8Array([1]),
    u16(pps.length),
    pps,
  );
}

function makeHvcC(nalLengthSize = 4, extraSeiArrays: { nalType: 39 | 40; nalus: Uint8Array[] }[] = []): Uint8Array {
  const fixed = new Uint8Array(22);
  fixed[0] = 1; // configurationVersion
  fixed[21] = 0xfc | ((nalLengthSize - 1) & 0x03);
  const vps = new Uint8Array([(32 << 1) & 0x7e, 0x01, 0xaa, 0xbb]);
  const arrays: { header: number; nalus: Uint8Array[] }[] = [
    { header: 0x80 | 32, nalus: [vps] },
    ...extraSeiArrays.map((a) => ({ header: 0x80 | a.nalType, nalus: a.nalus })),
  ];
  const parts: Uint8Array[] = [fixed, new Uint8Array([arrays.length])];
  for (const a of arrays) {
    parts.push(new Uint8Array([a.header]), u16(a.nalus.length));
    for (const n of a.nalus) parts.push(u16(n.length), n);
  }
  return box("hvcC", ...parts);
}

interface SyntheticVideoSpec {
  codec: "avc1" | "hvc1";
  videoSamples: Uint8Array[];
  audioSamples?: Uint8Array[];
  mdiaHandlerName?: string;
  minfHandlerName?: string;
  compressorName?: string;
  moovFirst?: boolean;
  co64?: boolean;
  fixedVideoStsz?: boolean;
  hvcCExtraSei?: { nalType: 39 | 40; nalus: Uint8Array[] }[];
}

function buildVideoMp4(spec: SyntheticVideoSpec): Uint8Array {
  const ftyp = box("ftyp", "isom", u32(0x200), "isomiso2avc1mp41");
  const configBox = spec.codec === "avc1" ? makeAvcC(4) : makeHvcC(4, spec.hvcCExtraSei ?? []);
  const videoEntry = makeVisualSampleEntry(spec.codec, spec.compressorName ?? "", configBox);
  const audioSamples = spec.audioSamples ?? [];

  const makeTrak = (
    handler: "vide" | "soun",
    id: number,
    samples: Uint8Array[],
    offsets: number[],
    stsdBox: Uint8Array,
    fixedStsz: boolean,
  ): Uint8Array => {
    const n = samples.length;
    const tkhd = full("tkhd", 0, 7, u32(0), u32(0), u32(id), u32(0), u32(1000), new Uint8Array(8), u16(0), u16(0), u16(0x0100), u16(0), new Uint8Array(36), u32(0), u32(0));
    const mdhd = full("mdhd", 0, 0, u32(0), u32(0), u32(1000), u32(1000), u16(0x55c4), u16(0));
    const hdlr = full("hdlr", 0, 0, u32(0), handler, new Uint8Array(12), spec.mdiaHandlerName ?? "\0");
    const header = handler === "vide" ? full("vmhd", 0, 1, new Uint8Array(8)) : full("smhd", 0, 0, new Uint8Array(4));
    const minfHdlr =
      handler === "vide" && spec.minfHandlerName
        ? [full("hdlr", 0, 0, u32(0), "alis", new Uint8Array(12), spec.minfHandlerName)]
        : [];
    const dinf = box("dinf", full("dref", 0, 0, u32(1), full("url ", 0, 1)));
    const stts = full("stts", 0, 0, u32(1), u32(n), u32(1));
    const stsc = full("stsc", 0, 0, u32(1), u32(1), u32(1), u32(1));
    const stsz = fixedStsz
      ? full("stsz", 0, 0, u32(samples[0]!.length), u32(n))
      : full("stsz", 0, 0, u32(0), u32(n), ...samples.map((s) => u32(s.length)));
    const stco = spec.co64
      ? full("co64", 0, 0, u32(n), ...offsets.map((o) => concatBytes([u32(0), u32(o)])))
      : full("stco", 0, 0, u32(n), ...offsets.map((o) => u32(o)));
    const stbl = box("stbl", stsdBox, stts, stsc, stsz, stco);
    const minf = box("minf", header, ...minfHdlr, dinf, stbl);
    const mdia = box("mdia", mdhd, hdlr, minf);
    return box("trak", tkhd, mdia);
  };

  const makeMoov = (vOffsets: number[], aOffsets: number[]): Uint8Array => {
    const mvhd = full("mvhd", 0, 0, u32(0), u32(0), u32(1000), u32(1000), u32(0x00010000), u16(0x0100), new Uint8Array(10), new Uint8Array(36), new Uint8Array(24), u32(3));
    const vStsd = full("stsd", 0, 0, u32(1), videoEntry);
    const traks = [makeTrak("vide", 1, spec.videoSamples, vOffsets, vStsd, !!spec.fixedVideoStsz)];
    if (audioSamples.length > 0) {
      const aStsd = full("stsd", 0, 0, u32(0));
      traks.push(makeTrak("soun", 2, audioSamples, aOffsets, aStsd, false));
    }
    return box("moov", mvhd, ...traks);
  };

  // Interleave video and audio samples in mdat: v0, a0, v1, a1, ...
  const interleaved: { kind: "v" | "a"; idx: number; bytes: Uint8Array }[] = [];
  const maxLen = Math.max(spec.videoSamples.length, audioSamples.length);
  for (let i = 0; i < maxLen; i++) {
    if (i < spec.videoSamples.length) interleaved.push({ kind: "v", idx: i, bytes: spec.videoSamples[i]! });
    if (i < audioSamples.length) interleaved.push({ kind: "a", idx: i, bytes: audioSamples[i]! });
  }

  const placeholderMoov = makeMoov(
    spec.videoSamples.map(() => 0),
    audioSamples.map(() => 0),
  );
  const mdatStart = spec.moovFirst ? ftyp.length + placeholderMoov.length : ftyp.length;
  let cursor = mdatStart + 8;
  const vOffsets = new Array<number>(spec.videoSamples.length);
  const aOffsets = new Array<number>(audioSamples.length);
  for (const item of interleaved) {
    if (item.kind === "v") vOffsets[item.idx] = cursor;
    else aOffsets[item.idx] = cursor;
    cursor += item.bytes.length;
  }
  const moov = makeMoov(vOffsets, aOffsets);
  const mdat = box("mdat", ...interleaved.map((i) => i.bytes));
  return spec.moovFirst ? concatBytes([ftyp, moov, mdat]) : concatBytes([ftyp, mdat, moov]);
}

async function readTrackSamples(mp4: Uint8Array): Promise<Record<string, Uint8Array[]>> {
  const f = new MemoryRandomAccessFile(new Uint8Array(mp4));
  const { boxes } = await walkTopLevel(f);
  const moovTop = boxes.find((b) => b.type === "moov")!;
  const buf = mp4.subarray(moovTop.start, moovTop.start + moovTop.size);
  const [moov] = parseBoxes(buf, 0, buf.length);
  const result: Record<string, Uint8Array[]> = {};
  for (const t of moov!.children!.filter((c) => c.type === "trak")) {
    const h = handlerType(buf, t)!;
    const stbl = findChild(t, "mdia", "minf", "stbl")!;
    const { offsets } = chunkOffsets(buf, stbl);
    const stsz = findChild(stbl, "stsz")!;
    const p = stsz.start + stsz.header;
    const fixed = u32be(buf, p + 4);
    result[h] = offsets.map((o, i) => {
      const len = fixed !== 0 ? fixed : u32be(buf, p + 12 + i * 4);
      return mp4.subarray(o, o + len);
    });
  }
  return result;
}

async function runSanitize(mp4: Uint8Array): Promise<Uint8Array> {
  const seg = await sanitizeMp4(new MemoryRandomAccessFile(new Uint8Array(mp4)));
  const out = await readAll(seg, 64 * 1024 * 1024);
  expect(await auditMp4(new MemoryRandomAccessFile(new Uint8Array(out)))).toEqual([]);
  return out;
}

describe("mp4-sei pure helpers", () => {
  it("RBSP emulation-prevention add/remove round-trips 0x00 0x00 0x00..0x03 sequences", () => {
    const rbsp = new Uint8Array([0x00, 0x00, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x02, 0x00, 0x00, 0x03, 0x00, 0x00, 0x04, 0x80]);
    const escaped = addEmulationPrevention(rbsp);
    // Must not contain raw start code 0x00 0x00 0x00 or 0x00 0x00 0x01
    for (let i = 0; i + 2 < escaped.length; i++) {
      expect(escaped[i] === 0 && escaped[i + 1] === 0 && escaped[i + 2]! <= 2).toBe(false);
    }
    expect(Array.from(removeEmulationPrevention(escaped))).toEqual(Array.from(rbsp));
  });

  it("stripSeiNal drops standalone type-5 NAL and preserves non-type-5 messages in multi-message SEI", () => {
    const x264 = enc.encode("x264 - core 164 r3108");
    const standalone = makeAvcSeiNal([{ payloadType: 5, payload: x264 }]);
    expect(stripSeiNal("avc", standalone)).toEqual({ modified: true, nal: null });

    // Multi-message SEI: type 1 (pic_timing), type 5 (user_data_unregistered), type 137 (HDR mastering display with 00 00 01),
    // and type 128 (starts with 0x80 — must NOT be mistaken for rbsp_trailing_bits!).
    const picTiming = new Uint8Array([0x11, 0x22, 0x33]);
    const hdrMastering = new Uint8Array([0x00, 0x00, 0x01, 0xde, 0xad, 0x00, 0x00, 0x03, 0xbe, 0xef]);
    const type128 = new Uint8Array([0x42, 0x43]);
    const mixed = makeAvcSeiNal([
      { payloadType: 1, payload: picTiming },
      { payloadType: 5, payload: x264 },
      { payloadType: 137, payload: hdrMastering },
      { payloadType: 128, payload: type128 },
    ]);
    const res = stripSeiNal("avc", mixed);
    expect(res.modified).toBe(true);
    expect(res.nal).not.toBeNull();
    const parsed = parseSeiMessages(removeEmulationPrevention(res.nal!.subarray(1)));
    expect(parsed.map((m) => m.payloadType)).toEqual([1, 137, 128]);
    expect(Array.from(parsed[0]!.payload)).toEqual(Array.from(picTiming));
    expect(Array.from(parsed[1]!.payload)).toEqual(Array.from(hdrMastering));
    expect(Array.from(parsed[2]!.payload)).toEqual(Array.from(type128));
  });

  it("fails closed on malformed/truncated SEI NAL", () => {
    // payloadType=5, payloadSize=50, only 3 bytes of payload
    const bad = new Uint8Array([0x06, 0x05, 50, 0x41, 0x42, 0x43]);
    expect(() => stripSeiNal("avc", bad)).toThrow(MetadataStripError);
    expect(() => stripVideoSampleSei(lengthPrefixed(bad), "avc", 4)).toThrow(MetadataStripError);
  });
});

describe("MP4 hdlr, stsd compressorname, and H.264/HEVC SEI type-5 sanitization", () => {
  it("zeroes mdia/hdlr, minf/hdlr, and visual stsd compressorname and auditMp4 enforces both", async () => {
    const idr = new Uint8Array([0x65, 0x88, 0x84, 0x01, 0x02, 0x03]);
    const dirty = buildVideoMp4({
      codec: "avc1",
      videoSamples: [lengthPrefixed(idr)],
      mdiaHandlerName: "Core Media Video\0",
      minfHandlerName: "Apple Alias Data Handler\0",
      compressorName: "Apple H.264",
    });

    const problemsBefore = await auditMp4(new MemoryRandomAccessFile(new Uint8Array(dirty)));
    expect(problemsBefore).toContain("hdlr has a name");
    expect(problemsBefore).toContain("stsd has compressorname");

    const clean = await runSanitize(dirty);
    const text = latin1(clean);
    expect(text).not.toContain("Core Media Video");
    expect(text).not.toContain("Apple Alias Data Handler");
    expect(text).not.toContain("Apple H.264");
    expect(clean.length).toBe(dirty.length); // in-place zero-fill keeps exact size
  });

  for (const moovFirst of [false, true]) {
    for (const co64 of [false, true]) {
      it(`H.264: strips standalone & multi-message SEI type-5, preserves HDR SEI & audio (moovFirst=${moovFirst}, co64=${co64})`, async () => {
        const x264 = enc.encode("x264 - core 164 r3108 - H.264/MPEG-4 AVC codec");
        const lavc = enc.encode("Lavc60.31.102 libx264");
        const hdrPayload = new Uint8Array([0x00, 0x00, 0x01, 0x10, 0x20, 0x00, 0x00, 0x03, 0x30]);
        const idr0 = new Uint8Array([0x65, 0x88, 0x01, 0x02, 0x03, 0x04]);
        const slice1 = new Uint8Array([0x41, 0x9a, 0x05, 0x06, 0x07, 0x08]);

        const sample0 = concatBytes([
          lengthPrefixed(makeAvcSeiNal([{ payloadType: 5, payload: x264 }])),
          lengthPrefixed(idr0),
        ]);
        const sample1 = concatBytes([
          lengthPrefixed(
            makeAvcSeiNal([
              { payloadType: 137, payload: hdrPayload },
              { payloadType: 5, payload: lavc },
            ]),
          ),
          lengthPrefixed(slice1),
        ]);
        const audio0 = patternBytes(64, 11);
        const audio1 = patternBytes(48, 12);

        const dirty = buildVideoMp4({
          codec: "avc1",
          videoSamples: [sample0, sample1],
          audioSamples: [audio0, audio1],
          mdiaHandlerName: "VideoHandler\0",
          compressorName: "AVC Coding",
          moovFirst,
          co64,
        });

        const beforeProblems = await auditMp4(new MemoryRandomAccessFile(new Uint8Array(dirty)));
        expect(beforeProblems).toContain("video sample has SEI user_data_unregistered");

        const clean = await runSanitize(dirty);
        const cleanText = latin1(clean);
        expect(cleanText).not.toContain("x264");
        expect(cleanText).not.toContain("Lavc");
        expect(cleanText).not.toContain("VideoHandler");
        expect(cleanText).not.toContain("AVC Coding");
        expect(clean.length).toBeLessThan(dirty.length);

        const tracks = await readTrackSamples(clean);
        // Audio samples must be byte-for-byte untouched and reachable at their relocated offsets.
        expect(Array.from(tracks.soun![0]!)).toEqual(Array.from(audio0));
        expect(Array.from(tracks.soun![1]!)).toEqual(Array.from(audio1));
        // Sample 0: standalone SEI type-5 completely removed, only IDR remains.
        expect(Array.from(tracks.vide![0]!)).toEqual(Array.from(lengthPrefixed(idr0)));
        // Sample 1: HDR type-137 preserved byte-for-byte, type-5 removed, slice1 intact.
        const expectedSample1 = concatBytes([
          lengthPrefixed(makeAvcSeiNal([{ payloadType: 137, payload: hdrPayload }])),
          lengthPrefixed(slice1),
        ]);
        expect(Array.from(tracks.vide![1]!)).toEqual(Array.from(expectedSample1));
      });
    }
  }

  it("HEVC: strips PREFIX_SEI (39) and SUFFIX_SEI (40) type-5 in both mdat and hvcC while preserving HDR SEI", async () => {
    const x265 = enc.encode("x265 (build 199) - HEVC encoder");
    const hdrLight = new Uint8Array([0x03, 0xe8, 0x01, 0x90]); // content light level (type 144)
    const idr = new Uint8Array([(19 << 1) & 0x7e, 0x01, 0xde, 0xad, 0xbe, 0xef]);

    const hvcCSei = makeHevcSeiNal(39, [{ payloadType: 5, payload: x265 }]);
    const sample0 = concatBytes([
      lengthPrefixed(
        makeHevcSeiNal(39, [
          { payloadType: 5, payload: x265 },
          { payloadType: 144, payload: hdrLight },
        ]),
      ),
      lengthPrefixed(idr),
      lengthPrefixed(makeHevcSeiNal(40, [{ payloadType: 5, payload: enc.encode("Lavc-hevc-suffix") }])),
    ]);
    const audio0 = patternBytes(40, 21);

    const dirty = buildVideoMp4({
      codec: "hvc1",
      videoSamples: [sample0],
      audioSamples: [audio0],
      mdiaHandlerName: "Apple Video Media Handler\0",
      compressorName: "HEVC",
      moovFirst: true,
      hvcCExtraSei: [{ nalType: 39, nalus: [hvcCSei] }],
    });

    const beforeProblems = await auditMp4(new MemoryRandomAccessFile(new Uint8Array(dirty)));
    expect(beforeProblems).toContain("codec config has SEI user_data_unregistered");
    expect(beforeProblems).toContain("video sample has SEI user_data_unregistered");

    const clean = await runSanitize(dirty);
    const text = latin1(clean);
    expect(text).not.toContain("x265");
    expect(text).not.toContain("Lavc-hevc-suffix");
    expect(text).not.toContain("Apple Video Media Handler");

    const tracks = await readTrackSamples(clean);
    expect(Array.from(tracks.soun![0]!)).toEqual(Array.from(audio0));
    const expectedSample0 = concatBytes([
      lengthPrefixed(makeHevcSeiNal(39, [{ payloadType: 144, payload: hdrLight }])),
      lengthPrefixed(idr),
    ]);
    expect(Array.from(tracks.vide![0]!)).toEqual(Array.from(expectedSample0));
  });

  it("handles constant-size stsz (sample_size != 0) by converting to per-sample table when SEI is stripped", async () => {
    const idrA = new Uint8Array([0x65, 0x01, 0x02, 0x03]);
    const sei = makeAvcSeiNal([{ payloadType: 5, payload: enc.encode("x264-fixed") }]);
    const sample0 = concatBytes([lengthPrefixed(sei), lengthPrefixed(idrA)]);
    // Make sample1 the exact same byte length as sample0 so stsz can use constant sample_size != 0.
    const idrB = new Uint8Array(sample0.length - 4);
    idrB[0] = 0x65;
    const sample1 = lengthPrefixed(idrB);
    expect(sample1.length).toBe(sample0.length);

    const dirty = buildVideoMp4({
      codec: "avc1",
      videoSamples: [sample0, sample1],
      audioSamples: [patternBytes(32, 7)],
      moovFirst: true,
      fixedVideoStsz: true,
    });

    const clean = await runSanitize(dirty);
    const tracks = await readTrackSamples(clean);
    expect(Array.from(tracks.vide![0]!)).toEqual(Array.from(lengthPrefixed(idrA)));
    expect(Array.from(tracks.vide![1]!)).toEqual(Array.from(sample1));
    expect(Array.from(tracks.soun![0]!)).toEqual(Array.from(patternBytes(32, 7)));
  });
});
