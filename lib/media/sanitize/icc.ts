/**
 * P2-04 (Option 3): canonical vendor-neutral Display P3 ICC profile and a strict,
 * bounds-checked ICC classifier.
 *
 * - No sender ICC byte ever survives into an outgoing image.
 * - Incoming ICC profiles (and PNG cICP) are classified only by their D50 rXYZ/gXYZ/bXYZ primaries.
 * - Display P3 images get our hardcoded deterministic ICC v4.3 Display P3 profile (no vendor,
 *   device, copyright-holder or timestamp data). sRGB and unknown profiles are dropped
 *   (untagged = sRGB; other wide-gamut photos are converted to sRGB natively at re-encode).
 * - The audit accepts an ICC profile only if it equals CANONICAL_DISPLAY_P3_ICC byte-for-byte.
 */
import { Unzlib, zlibSync } from "fflate";

import { concatBytes, fourcc, setU32be, u32be } from "./bytes";

export type IccColorSpace = "display-p3" | "srgb" | "other";

/** Upper bound for incoming (inflated) ICC profile bytes. */
export const MAX_ICC_BYTES = 256 * 1024;
const MAX_TAG_COUNT = 256;
const PRIMARY_TOLERANCE = 0.015;

type Triple = readonly [number, number, number];

/** Bradford-adapted (D65 to D50) Display P3 primaries. */
export const DISPLAY_P3_PRIMARIES: { r: Triple; g: Triple; b: Triple } = {
  r: [0.51512, 0.2412, -0.00105],
  g: [0.29198, 0.69225, 0.04189],
  b: [0.1571, 0.06657, 0.78407],
};

/** Bradford-adapted sRGB primaries. */
export const SRGB_PRIMARIES: { r: Triple; g: Triple; b: Triple } = {
  r: [0.43607, 0.22249, 0.01392],
  g: [0.38515, 0.71687, 0.09708],
  b: [0.14307, 0.06061, 0.7141],
};

function setS15(b: Uint8Array, o: number, v: number): void {
  setU32be(b, o, Math.round(v * 65536) >>> 0);
}

function readS15(b: Uint8Array, o: number): number {
  return (u32be(b, o) | 0) / 65536;
}

function ascii(b: Uint8Array, o: number, s: string): void {
  for (let i = 0; i < s.length; i++) b[o + i] = s.charCodeAt(i);
}

const pad4 = (n: number) => (n + 3) & ~3;

function mluc(text: string): Uint8Array {
  const out = new Uint8Array(pad4(28 + text.length * 2));
  ascii(out, 0, "mluc");
  setU32be(out, 8, 1);
  setU32be(out, 12, 12);
  ascii(out, 16, "enUS");
  setU32be(out, 20, text.length * 2);
  setU32be(out, 24, 28);
  for (let i = 0; i < text.length; i++) out[29 + i * 2] = text.charCodeAt(i);
  return out;
}

function xyz(t: Triple): Uint8Array {
  const out = new Uint8Array(20);
  ascii(out, 0, "XYZ ");
  t.forEach((v, i) => setS15(out, 8 + i * 4, v));
  return out;
}

function sf32(values: readonly number[]): Uint8Array {
  const out = new Uint8Array(8 + values.length * 4);
  ascii(out, 0, "sf32");
  values.forEach((v, i) => setS15(out, 8 + i * 4, v));
  return out;
}

/** parametricCurveType function 3: the sRGB transfer curve used by Display P3. */
function srgbPara(): Uint8Array {
  const out = new Uint8Array(32);
  ascii(out, 0, "para");
  out[9] = 3;
  [2.4, 1 / 1.055, 0.055 / 1.055, 1 / 12.92, 0.04045].forEach((v, i) => setS15(out, 12 + i * 4, v));
  return out;
}

function buildCanonical(): Uint8Array {
  const payloads: { sigs: string[]; data: Uint8Array }[] = [
    { sigs: ["desc"], data: mluc("Display P3") },
    { sigs: ["cprt"], data: mluc("Public Domain") },
    // ICC v4: media white point is the PCS illuminant (D50); D65 adaptation lives in chad.
    { sigs: ["wtpt"], data: xyz([0.9642, 1.0, 0.8249]) },
    { sigs: ["chad"], data: sf32([1.047882, 0.022919, -0.050217, 0.029587, 0.990479, -0.017059, -0.009232, 0.015076, 0.751678]) },
    { sigs: ["rXYZ"], data: xyz(DISPLAY_P3_PRIMARIES.r) },
    { sigs: ["gXYZ"], data: xyz(DISPLAY_P3_PRIMARIES.g) },
    { sigs: ["bXYZ"], data: xyz(DISPLAY_P3_PRIMARIES.b) },
    { sigs: ["rTRC", "gTRC", "bTRC"], data: srgbPara() },
  ];
  const tagCount = payloads.reduce((n, p) => n + p.sigs.length, 0);
  const table = new Uint8Array(4 + tagCount * 12);
  setU32be(table, 0, tagCount);
  let offset = 128 + table.length;
  let i = 0;
  const parts: Uint8Array[] = [];
  for (const p of payloads) {
    for (const sig of p.sigs) {
      ascii(table, 4 + i * 12, sig);
      setU32be(table, 8 + i * 12, offset);
      setU32be(table, 12 + i * 12, p.data.length);
      i++;
    }
    const padded = new Uint8Array(pad4(p.data.length));
    padded.set(p.data);
    parts.push(padded);
    offset += padded.length;
  }
  const header = new Uint8Array(128);
  setU32be(header, 0, offset);
  header[8] = 0x04;
  header[9] = 0x30;
  ascii(header, 12, "mntr");
  ascii(header, 16, "RGB ");
  ascii(header, 20, "XYZ ");
  ascii(header, 36, "acsp");
  setS15(header, 68, 0.9642);
  setS15(header, 72, 1.0);
  setS15(header, 76, 0.8249);
  return concatBytes([header, table, ...parts]);
}

/** Deterministic, minimal, vendor-neutral ICC v4.3 Display P3 profile. */
export const CANONICAL_DISPLAY_P3_ICC: Uint8Array = buildCanonical();

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

export function pngCrc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]!) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** Build a complete PNG chunk (length, type, data, CRC). */
export function pngChunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  setU32be(out, 0, data.length);
  ascii(out, 4, type);
  out.set(data, 8);
  setU32be(out, 8 + data.length, pngCrc32(out.subarray(4, 8 + data.length)));
  return out;
}

/** PNG iCCP payload: "Display P3", NUL, compression 0, zlib(canonical profile). Deterministic. */
export const CANONICAL_DISPLAY_P3_PNG_ICCP_DATA: Uint8Array = concatBytes([
  new TextEncoder().encode("Display P3"),
  new Uint8Array([0, 0]),
  zlibSync(CANONICAL_DISPLAY_P3_ICC, { level: 6 }),
]);

export const CANONICAL_DISPLAY_P3_PNG_ICCP_CHUNK: Uint8Array = pngChunk("iCCP", CANONICAL_DISPLAY_P3_PNG_ICCP_DATA);

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i]! ^ b[i]!;
  return diff === 0;
}

export function isCanonicalDisplayP3Icc(profile: Uint8Array): boolean {
  return sameBytes(profile, CANONICAL_DISPLAY_P3_ICC);
}

export function isCanonicalDisplayP3PngIccpData(data: Uint8Array): boolean {
  return sameBytes(data, CANONICAL_DISPLAY_P3_PNG_ICCP_DATA);
}

const near = (a: Triple, b: Triple) => a.every((v, i) => Math.abs(v - b[i]!) <= PRIMARY_TOLERANCE);

/** Classify an untrusted ICC profile by its primaries. Never throws; malformed means "other". */
export function classifyIccProfile(profile: Uint8Array): IccColorSpace {
  try {
    if (profile.length < 132 || profile.length > MAX_ICC_BYTES) return "other";
    const size = u32be(profile, 0);
    if (size < 132 || size > profile.length) return "other";
    if (fourcc(profile, 36) !== "acsp" || fourcc(profile, 16) !== "RGB " || fourcc(profile, 20) !== "XYZ ") return "other";
    const count = u32be(profile, 128);
    if (count === 0 || count > MAX_TAG_COUNT || 132 + count * 12 > size) return "other";
    const found: Record<string, Triple> = {};
    for (let i = 0; i < count; i++) {
      const e = 132 + i * 12;
      const sig = fourcc(profile, e);
      if (sig !== "rXYZ" && sig !== "gXYZ" && sig !== "bXYZ") continue;
      const off = u32be(profile, e + 4);
      const len = u32be(profile, e + 8);
      if (off < 132 || len < 20 || off + len > size || fourcc(profile, off) !== "XYZ ") return "other";
      found[sig] = [readS15(profile, off + 8), readS15(profile, off + 12), readS15(profile, off + 16)];
    }
    const r = found.rXYZ;
    const g = found.gXYZ;
    const b = found.bXYZ;
    if (!r || !g || !b) return "other";
    if (near(r, DISPLAY_P3_PRIMARIES.r) && near(g, DISPLAY_P3_PRIMARIES.g) && near(b, DISPLAY_P3_PRIMARIES.b)) return "display-p3";
    if (near(r, SRGB_PRIMARIES.r) && near(g, SRGB_PRIMARIES.g) && near(b, SRGB_PRIMARIES.b)) return "srgb";
    return "other";
  } catch {
    return "other";
  }
}

/** PNG cICP (H.273): [12,13,0,1] is Display P3, [1,13,0,1] is sRGB. */
export function classifyPngCicp(data: Uint8Array): IccColorSpace {
  if (data.length !== 4 || data[2] !== 0 || data[3] !== 1 || data[1] !== 13) return "other";
  if (data[0] === 12) return "display-p3";
  if (data[0] === 1) return "srgb";
  return "other";
}

/** Inflate a zlib stream with a hard output cap (zip-bomb safe). Null on error or overflow. */
export function safeInflateIcc(compressed: Uint8Array, maxBytes: number = MAX_ICC_BYTES): Uint8Array | null {
  if (compressed.length === 0) return null;
  const parts: Uint8Array[] = [];
  let total = 0;
  let overflow = false;
  try {
    const z = new Unzlib((chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        overflow = true;
        throw new Error("ICC too large");
      }
      parts.push(chunk);
    });
    for (let o = 0; o < compressed.length && !overflow; o += 4096) {
      z.push(compressed.subarray(o, Math.min(compressed.length, o + 4096)), o + 4096 >= compressed.length);
    }
  } catch {
    return null;
  }
  if (overflow || total === 0) return null;
  return concatBytes(parts);
}
