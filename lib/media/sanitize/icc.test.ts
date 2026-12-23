/**
 * P2-04 (Option 3): canonical Display P3 ICC profile, classifier and the image sanitizer's colour
 * handling. Every profile and image is built here; no real photos or vendor profiles.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { zlibSync } from "fflate";
import { describe, expect, it } from "vitest";

import { buildJpeg, buildPng, buildWebp } from "@/lib/test/media-fixtures";

import {
  CANONICAL_DISPLAY_P3_ICC,
  CANONICAL_DISPLAY_P3_PNG_ICCP_DATA,
  DISPLAY_P3_PRIMARIES,
  MAX_ICC_BYTES,
  SRGB_PRIMARIES,
  classifyIccProfile,
  classifyPngCicp,
  isCanonicalDisplayP3Icc,
  pngChunk,
  safeInflateIcc,
} from "./icc";
import { CANONICAL_JPEG_APP2, CANONICAL_WEBP_ICCP, auditImage, parsePng, parseWebp, stripImage } from "./image";

const enc = new TextEncoder();
type T3 = readonly [number, number, number];
const u32 = (v: number) => new Uint8Array([v >>> 24, (v >>> 16) & 255, (v >>> 8) & 255, v & 255]);
const cat = (...p: Uint8Array[]) => {
  const out = new Uint8Array(p.reduce((n, x) => n + x.length, 0));
  let o = 0;
  for (const x of p) {
    out.set(x, o);
    o += x.length;
  }
  return out;
};
const s15 = (v: number) => u32(Math.round(v * 65536) >>> 0);
const xyzTag = (t: T3) => cat(enc.encode("XYZ "), new Uint8Array(4), s15(t[0]), s15(t[1]), s15(t[2]));
const latin = (b: Uint8Array) => String.fromCharCode(...b);
const find = (hay: Uint8Array, needle: Uint8Array) => latin(hay).indexOf(latin(needle));

/** A vendor-style profile: Apple-like desc/cprt text and a creation date, with the given primaries. */
function vendorProfile(p: { r: T3; g: T3; b: T3 }, opts: { pad?: number } = {}): Uint8Array {
  const tags: [string, Uint8Array][] = [
    ["desc", cat(enc.encode("desc"), new Uint8Array(4), u32(20), enc.encode("Apple Display P3 iPhone 15 Pro"))],
    ["cprt", cat(enc.encode("text"), new Uint8Array(4), enc.encode("Copyright Apple Inc., 2024"))],
    ["rXYZ", xyzTag(p.r)],
    ["gXYZ", xyzTag(p.g)],
    ["bXYZ", xyzTag(p.b)],
    ["zPAD", new Uint8Array(opts.pad ?? 0)],
  ];
  const table: Uint8Array[] = [u32(tags.length)];
  const data: Uint8Array[] = [];
  let off = 128 + 4 + tags.length * 12;
  for (const [sig, d] of tags) {
    const padded = new Uint8Array((d.length + 3) & ~3);
    padded.set(d);
    table.push(enc.encode(sig), u32(off), u32(d.length));
    data.push(padded);
    off += padded.length;
  }
  const header = new Uint8Array(128);
  header.set(u32(off), 0);
  header.set(enc.encode("appl"), 4);
  header.set([2, 0x10], 8);
  header.set(enc.encode("mntrRGB XYZ "), 12);
  header.set([0x07, 0xe8, 0, 5, 0, 6, 0, 7, 0, 8, 0, 9], 24); // 2024-05-06 07:08:09
  header.set(enc.encode("acspAPPL"), 36);
  header.set(enc.encode("appl"), 48);
  return cat(header, ...table, ...data);
}

const ADOBE_RGB = { r: [0.60974, 0.31111, 0.01947], g: [0.20528, 0.62567, 0.06087], b: [0.14919, 0.06322, 0.74457] } as const;
const P3 = vendorProfile(DISPLAY_P3_PRIMARIES);
const SRGB = vendorProfile(SRGB_PRIMARIES);
const ADOBE = vendorProfile(ADOBE_RGB);
const SENDER_STRINGS = ["Apple", "Copyright", "iPhone", "appl", "APPL"];
const noSenderStrings = (b: Uint8Array) => SENDER_STRINGS.filter((s) => latin(b).includes(s));

// ---------- builders ----------

function seg(marker: number, body: Uint8Array): Uint8Array {
  return cat(new Uint8Array([0xff, marker, (body.length + 2) >> 8, (body.length + 2) & 255]), body);
}
function jpegWithIcc(profile: Uint8Array, pieces = 1): Uint8Array {
  const base = buildJpeg({ seed: 3 });
  const size = Math.ceil(profile.length / pieces);
  const segs: Uint8Array[] = [];
  for (let i = 0; i < pieces; i++) {
    segs.push(seg(0xe2, cat(enc.encode("ICC_PROFILE\0"), new Uint8Array([i + 1, pieces]), profile.subarray(i * size, (i + 1) * size))));
  }
  // insert after APP0 (SOI 2 bytes + APP0 18 bytes)
  return cat(base.subarray(0, 20), ...segs.reverse(), base.subarray(20));
}
function pngWith(extra: Uint8Array[]): Uint8Array {
  const base = buildPng();
  const { chunks } = parsePng(base);
  const ihdr = chunks[0]!;
  return cat(base.subarray(0, ihdr.end), ...extra, base.subarray(ihdr.end));
}
const iccpChunk = (profile: Uint8Array, name = "Apple P3") => pngChunk("iCCP", cat(enc.encode(name + "\0"), new Uint8Array([0]), zlibSync(profile)));
function webpWithIcc(profile: Uint8Array | null, flags = 0x20 | 0x08 | 0x04): Uint8Array {
  const riff = (type: string, d: Uint8Array) => cat(enc.encode(type), new Uint8Array([d.length & 255, (d.length >> 8) & 255, 0, 0]), d, new Uint8Array(d.length & 1));
  const body = cat(
    riff("VP8X", new Uint8Array([flags, 0, 0, 0, 3, 0, 0, 3, 0, 0])),
    profile ? riff("ICCP", profile) : new Uint8Array(0),
    riff("VP8 ", new Uint8Array(40).fill(7)),
    riff("EXIF", enc.encode("MM\0*PhoneMaker")),
    riff("XMP ", enc.encode("<x:xmpmeta>Apple</x:xmpmeta>")),
  );
  const size = 4 + body.length;
  return cat(enc.encode("RIFF"), new Uint8Array([size & 255, (size >> 8) & 255, 0, 0]), enc.encode("WEBP"), body);
}
const mutate = (b: Uint8Array, at: number) => {
  const c = new Uint8Array(b);
  c[at] = c[at]! ^ 1;
  return c;
};

// ---------- canonical profile ----------

describe("canonical Display P3 ICC profile", () => {
  it("is a valid, 4-byte aligned, deterministic ICC v4.3 display profile with no vendor data", () => {
    const p = CANONICAL_DISPLAY_P3_ICC;
    expect(p.length).toBe(512);
    expect(new DataView(p.buffer, p.byteOffset).getUint32(0)).toBe(p.length);
    expect(latin(p.subarray(12, 24))).toBe("mntrRGB XYZ ");
    expect(latin(p.subarray(36, 40))).toBe("acsp");
    expect([p[8], p[9]]).toEqual([4, 0x30]);
    expect([...p.subarray(24, 36)].every((x) => x === 0)).toBe(true); // no creation date
    expect([...p.subarray(40, 64)].every((x) => x === 0)).toBe(true); // no platform/vendor/model
    expect([...p.subarray(80, 128)].every((x) => x === 0)).toBe(true); // no creator / profile id
    const dv = new DataView(p.buffer, p.byteOffset);
    const count = dv.getUint32(128);
    expect(count).toBe(10);
    for (let i = 0; i < count; i++) {
      const off = dv.getUint32(132 + i * 12 + 4);
      const len = dv.getUint32(132 + i * 12 + 8);
      expect(off % 4).toBe(0);
      expect(off + len).toBeLessThanOrEqual(p.length);
    }
    expect(noSenderStrings(p)).toEqual([]);
    expect(classifyIccProfile(p)).toBe("display-p3");
    expect(isCanonicalDisplayP3Icc(p)).toBe(true);
  });

  it("isCanonicalDisplayP3Icc rejects every 1-byte mutation and any length change", () => {
    for (let i = 0; i < CANONICAL_DISPLAY_P3_ICC.length; i += 7) expect(isCanonicalDisplayP3Icc(mutate(CANONICAL_DISPLAY_P3_ICC, i))).toBe(false);
    expect(isCanonicalDisplayP3Icc(CANONICAL_DISPLAY_P3_ICC.subarray(1))).toBe(false);
    expect(isCanonicalDisplayP3Icc(cat(CANONICAL_DISPLAY_P3_ICC, new Uint8Array(1)))).toBe(false);
  });
});

describe("classifyIccProfile / classifyPngCicp / safeInflateIcc", () => {
  it("classifies vendor Display P3, sRGB and Adobe RGB by primaries", () => {
    expect(classifyIccProfile(P3)).toBe("display-p3");
    expect(classifyIccProfile(SRGB)).toBe("srgb");
    expect(classifyIccProfile(ADOBE)).toBe("other");
    const close = { r: [0.5151 + 0.01, 0.2412, -0.001] as const, g: DISPLAY_P3_PRIMARIES.g, b: DISPLAY_P3_PRIMARIES.b };
    expect(classifyIccProfile(vendorProfile(close))).toBe("display-p3");
  });

  it("never throws on malformed input and returns other", () => {
    const bad: Uint8Array[] = [new Uint8Array(0), new Uint8Array(131), P3.subarray(0, 200), new Uint8Array(MAX_ICC_BYTES + 1)];
    const wrongSig = new Uint8Array(P3);
    wrongSig[36] = 0;
    const hugeCount = new Uint8Array(P3);
    hugeCount.set(u32(0xffffffff), 128);
    const badOffset = new Uint8Array(P3);
    badOffset.set(u32(0x7ffffff0), 132 + 2 * 12 + 4);
    const bigSize = new Uint8Array(P3);
    bigSize.set(u32(P3.length + 10), 0);
    bad.push(wrongSig, hugeCount, badOffset, bigSize);
    for (let i = 0; i < 200; i++) bad.push(P3.map((x, j) => (j % 37 === i % 37 ? (x + i) & 255 : x)));
    for (const b of bad) expect(() => classifyIccProfile(b)).not.toThrow();
    for (const b of bad.slice(0, 8)) expect(classifyIccProfile(b)).toBe("other");
  });

  it("cICP: only [12,13,0,1] is Display P3, [1,13,0,1] is sRGB", () => {
    expect(classifyPngCicp(new Uint8Array([12, 13, 0, 1]))).toBe("display-p3");
    expect(classifyPngCicp(new Uint8Array([1, 13, 0, 1]))).toBe("srgb");
    expect(classifyPngCicp(new Uint8Array([9, 16, 0, 1]))).toBe("other");
    expect(classifyPngCicp(new Uint8Array([12, 13, 0, 0]))).toBe("other");
    expect(classifyPngCicp(new Uint8Array([12, 13, 0]))).toBe("other");
  });

  it("safeInflateIcc caps output (zip bomb) and rejects garbage", () => {
    expect(safeInflateIcc(zlibSync(P3))).toEqual(P3);
    const bomb = zlibSync(new Uint8Array(MAX_ICC_BYTES * 8));
    expect(bomb.length).toBeLessThan(10_000);
    expect(safeInflateIcc(bomb)).toBeNull();
    expect(safeInflateIcc(new Uint8Array([1, 2, 3, 4, 5]))).toBeNull();
    expect(safeInflateIcc(new Uint8Array(0))).toBeNull();
  });
});

// ---------- JPEG ----------

describe("JPEG colour profiles", () => {
  it("Display P3 (multi-segment, vendor tags, out of order) is replaced by the canonical profile only", () => {
    for (const pieces of [1, 3]) {
      const dirty = jpegWithIcc(vendorProfile(DISPLAY_P3_PRIMARIES, { pad: 400 }), pieces);
      expect(auditImage(dirty)).not.toEqual([]);
      const clean = stripImage(dirty);
      expect(noSenderStrings(clean)).toEqual([]);
      expect(find(clean, CANONICAL_JPEG_APP2)).toBe(20); // right after SOI + APP0
      expect(latin(clean).split("ICC_PROFILE").length - 1).toBe(1);
      expect(auditImage(clean)).toEqual([]);
      expect(stripImage(clean)).toEqual(clean); // idempotent / deterministic
    }
  });

  it("sRGB, Adobe RGB, malformed and inconsistent ICC are dropped (untagged sRGB)", () => {
    const plain = stripImage(buildJpeg({ seed: 3 }));
    const cases = [jpegWithIcc(SRGB), jpegWithIcc(ADOBE), jpegWithIcc(P3.subarray(0, 100)), jpegWithIcc(new Uint8Array(300).fill(0x41))];
    const base = buildJpeg({ seed: 3 });
    const piece = (seq: number, count: number, body: Uint8Array) => seg(0xe2, cat(enc.encode("ICC_PROFILE "), new Uint8Array([seq, count]), body));
    // 2 of 3 pieces, duplicate sequence numbers, sequence 0
    cases.push(cat(base.subarray(0, 20), piece(1, 3, P3.subarray(0, 300)), piece(2, 3, P3.subarray(300)), base.subarray(20)));
    cases.push(cat(base.subarray(0, 20), piece(1, 2, P3.subarray(0, 300)), piece(1, 2, P3.subarray(300)), base.subarray(20)));
    cases.push(cat(base.subarray(0, 20), piece(0, 1, P3), base.subarray(20)));
    for (const c of cases) {
      const clean = stripImage(c);
      expect(clean).toEqual(plain);
      expect(latin(clean)).not.toContain("ICC_PROFILE");
      expect(auditImage(clean)).toEqual([]);
    }
  });

  it("the audit rejects non-canonical, mutated, split or duplicated ICC segments", () => {
    const clean = stripImage(jpegWithIcc(P3));
    const at = find(clean, CANONICAL_JPEG_APP2);
    for (const off of [4, 16, 17, 18 + 50, 18 + 511]) expect(auditImage(mutate(clean, at + off))).not.toEqual([]);
    const dup = cat(clean.subarray(0, at), CANONICAL_JPEG_APP2, clean.subarray(at));
    expect(auditImage(dup)).not.toEqual([]);
    expect(auditImage(jpegWithIcc(P3))).not.toEqual([]);
    expect(auditImage(jpegWithIcc(CANONICAL_DISPLAY_P3_ICC, 2))).not.toEqual([]);
  });

  it("a canonical P3 JPEG without APP0 gets the profile right after SOI", () => {
    const base = buildJpeg({ seed: 3 });
    const noApp0 = cat(base.subarray(0, 2), seg(0xe2, cat(enc.encode("ICC_PROFILE\0"), new Uint8Array([1, 1]), P3)), base.subarray(20));
    const clean = stripImage(noApp0);
    expect(find(clean, CANONICAL_JPEG_APP2)).toBe(2);
    expect(auditImage(clean)).toEqual([]);
  });
});

// ---------- PNG ----------

describe("PNG colour profiles", () => {
  const hasChunk = (b: Uint8Array, t: string) => parsePng(b).chunks.some((c) => c.type === t);
  const iccpData = (b: Uint8Array) => {
    const c = parsePng(b).chunks.find((x) => x.type === "iCCP")!;
    return b.subarray(c.start + 8, c.end - 4);
  };

  it("Display P3 via iCCP or cICP becomes the canonical iCCP right after IHDR; sRGB/gAMA/cHRM/cICP removed", () => {
    const viaIccp = pngWith([iccpChunk(vendorProfile(DISPLAY_P3_PRIMARIES)), pngChunk("gAMA", u32(45455))]);
    const viaCicp = pngWith([pngChunk("cICP", new Uint8Array([12, 13, 0, 1])), pngChunk("cHRM", new Uint8Array(32))]);
    for (const dirty of [viaIccp, viaCicp]) {
      expect(auditImage(dirty)).not.toEqual([]);
      const clean = stripImage(dirty);
      expect(parsePng(clean).chunks[1]!.type).toBe("iCCP");
      expect(iccpData(clean)).toEqual(CANONICAL_DISPLAY_P3_PNG_ICCP_DATA);
      for (const t of ["sRGB", "gAMA", "cHRM", "cICP"]) expect(hasChunk(clean, t)).toBe(false);
      expect(noSenderStrings(clean)).toEqual([]);
      expect(auditImage(clean)).toEqual([]);
      expect(stripImage(clean)).toEqual(clean);
    }
  });

  it("sRGB, Adobe RGB, malformed, bad compression and zip-bomb iCCP (and non-P3 cICP) are dropped", () => {
    const plain = buildPng();
    const badMethod = pngChunk("iCCP", cat(enc.encode("x\0"), new Uint8Array([1]), zlibSync(P3)));
    const bomb = pngChunk("iCCP", cat(enc.encode("x\0"), new Uint8Array([0]), zlibSync(new Uint8Array(MAX_ICC_BYTES * 4))));
    const garbage = pngChunk("iCCP", cat(enc.encode("x\0"), new Uint8Array([0, 1, 2, 3])));
    const noName = pngChunk("iCCP", cat(new Uint8Array([0, 0]), zlibSync(P3)));
    for (const extra of [iccpChunk(SRGB), iccpChunk(ADOBE), badMethod, bomb, garbage, noName, pngChunk("cICP", new Uint8Array([9, 16, 0, 1]))]) {
      const clean = stripImage(pngWith([extra]));
      expect(clean).toEqual(plain);
      expect(auditImage(clean)).toEqual([]);
    }
  });

  it("the audit rejects non-canonical or mutated iCCP, cICP, duplicates, and iCCP with sRGB", () => {
    const canon = pngChunk("iCCP", CANONICAL_DISPLAY_P3_PNG_ICCP_DATA);
    const ok = pngWith([canon]).filter(() => true);
    // buildPng includes sRGB, so a canonical iCCP inserted next to it must be refused
    expect(auditImage(ok)).toContain("iCCP together with sRGB");
    const clean = stripImage(pngWith([iccpChunk(P3)]));
    expect(auditImage(clean)).toEqual([]);
    const c = parsePng(clean).chunks[1]!;
    for (const off of [8, 18, 30, c.end - c.start - 5]) expect(auditImage(mutate(clean, c.start + off))).not.toEqual([]);
    const withCicp = cat(clean.subarray(0, c.end), pngChunk("cICP", new Uint8Array([12, 13, 0, 1])), clean.subarray(c.end));
    expect(auditImage(withCicp)).toContain("chunk cICP");
    const dup = cat(clean.subarray(0, c.end), canon, clean.subarray(c.end));
    expect(auditImage(dup)).toContain("more than one iCCP");
    expect(auditImage(pngWith([iccpChunk(CANONICAL_DISPLAY_P3_ICC)]))).not.toEqual([]); // sender re-compression
  });
});

// ---------- WebP ----------

describe("WebP colour profiles", () => {
  const flags = (b: Uint8Array) => b[parseWebp(b).chunks.find((c) => c.type === "VP8X")!.start + 8]!;

  it("Display P3 ICCP is replaced by the canonical ICCP after VP8X; ICC flag kept, EXIF/XMP flags cleared", () => {
    const dirty = webpWithIcc(vendorProfile(DISPLAY_P3_PRIMARIES, { pad: 1 }));
    expect(auditImage(dirty)).not.toEqual([]);
    const clean = stripImage(dirty);
    const types = parseWebp(clean).chunks.map((c) => c.type);
    expect(types).toEqual(["VP8X", "ICCP", "VP8 "]);
    expect(flags(clean)).toBe(0x20);
    expect(find(clean, CANONICAL_WEBP_ICCP)).toBeGreaterThan(0);
    expect(new DataView(clean.buffer, clean.byteOffset).getUint32(4, true)).toBe(clean.length - 8);
    expect(noSenderStrings(clean)).toEqual([]);
    expect(auditImage(clean)).toEqual([]);
    expect(stripImage(clean)).toEqual(clean);
  });

  it("sRGB, Adobe RGB and malformed ICCP are dropped and the flag cleared", () => {
    for (const p of [SRGB, ADOBE, new Uint8Array(21).fill(3)]) {
      const clean = stripImage(webpWithIcc(p));
      expect(parseWebp(clean).chunks.map((c) => c.type)).toEqual(["VP8X", "VP8 "]);
      expect(flags(clean)).toBe(0);
      expect(auditImage(clean)).toEqual([]);
    }
    expect(stripImage(buildWebp({ dirty: true }))).toEqual(buildWebp());
  });

  it("the audit rejects mutated ICCP, a flag without ICCP and ICCP without the flag", () => {
    const clean = stripImage(webpWithIcc(P3));
    const at = find(clean, CANONICAL_WEBP_ICCP);
    for (const off of [8, 100, 519]) expect(auditImage(mutate(clean, at + off))).not.toEqual([]);
    const vp8x = parseWebp(clean).chunks[0]!.start + 8;
    const noFlag = new Uint8Array(clean);
    noFlag[vp8x] = 0;
    expect(auditImage(noFlag)).toContain("VP8X ICC flag does not match ICCP");
    expect(auditImage(webpWithIcc(null, 0x20))).toContain("VP8X ICC flag does not match ICCP");
    expect(auditImage(webpWithIcc(CANONICAL_DISPLAY_P3_ICC, 0x20))).not.toEqual([]); // still has EXIF/XMP
  });
});

describe("native patches", () => {
  it("expo-sqlite and expo-image-manipulator patches exist and contain only source changes", () => {
    for (const name of ["expo-sqlite+58.0.20.patch", "expo-image-manipulator+58.0.16.patch"]) {
      const p = join(process.cwd(), "patches", name);
      expect(existsSync(p)).toBe(true);
      const text = readFileSync(p, "utf8");
      expect(text).not.toMatch(/\/android\/build\/|\/\.gradle\/|\/\.cxx\/|\/ios\/build\//);
    }
    const im = readFileSync(join(process.cwd(), "patches", "expo-image-manipulator+58.0.16.patch"), "utf8");
    expect(im).toContain("ColorSpace.Named.DISPLAY_P3");
    expect(im).toContain("CGColorSpace.displayP3");
  });
});
