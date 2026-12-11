/**
 * GC-15: remove document metadata from a PDF without re-writing its structure.
 *
 * Every change keeps the file the same length (bytes are overwritten with spaces), so every
 * cross-reference offset stays valid and the pages are untouched:
 *  - every document information dictionary (`/Info N G R`, in every trailer / xref stream of
 *    every incremental update) is emptied: `<< /Author (…) /Producer (…) … >>` → `<<   …   >>`;
 *  - every XMP metadata stream (`/Type /Metadata`, document or page level) has its data blanked
 *    and its `/Filter` / `/DecodeParms` removed, so what is left is an uncompressed stream of
 *    spaces (readers treat it as empty metadata).
 * Refused (MetadataStripError → the user is warned and decides): encrypted PDFs, and an
 * information dictionary that lives inside a compressed object stream (cannot be edited in place).
 */
import { fail } from "./errors";

/** Bytes → one char per byte, so string indexes are byte offsets. */
function toLatin1(b: Uint8Array): string {
  let s = "";
  const step = 0x8000;
  for (let i = 0; i < b.length; i += step) {
    s += String.fromCharCode(...b.subarray(i, Math.min(b.length, i + step)));
  }
  return s;
}

export function isPdf(b: Uint8Array): boolean {
  const head = toLatin1(b.subarray(0, Math.min(b.length, 1024)));
  return head.includes("%PDF-");
}

const WS = new Set([0x00, 0x09, 0x0a, 0x0c, 0x0d, 0x20]);
const DELIM = new Set("()<>[]{}/%".split("").map((c) => c.charCodeAt(0)));

function isWs(c: number): boolean {
  return WS.has(c);
}

/** Index just past a literal string starting at `i` (`(`), honouring nesting and escapes. */
function skipLiteralString(s: string, i: number): number {
  let depth = 0;
  for (let j = i; j < s.length; j++) {
    const c = s[j];
    if (c === "\\") {
      j++;
      continue;
    }
    if (c === "(") depth++;
    else if (c === ")") {
      depth--;
      if (depth === 0) return j + 1;
    }
  }
  return fail("pdf: unterminated string");
}

/** Index just past the dictionary that starts at `i` (`<<`). */
export function skipDict(s: string, i: number): number {
  if (s.slice(i, i + 2) !== "<<") return fail("pdf: expected dictionary");
  let depth = 0;
  let j = i;
  while (j < s.length) {
    const c = s[j];
    if (c === "(") {
      j = skipLiteralString(s, j);
      continue;
    }
    if (c === "%") {
      while (j < s.length && s[j] !== "\n" && s[j] !== "\r") j++;
      continue;
    }
    if (c === "<") {
      if (s[j + 1] === "<") {
        depth++;
        j += 2;
        continue;
      }
      const end = s.indexOf(">", j + 1);
      if (end < 0) return fail("pdf: unterminated hex string");
      j = end + 1;
      continue;
    }
    if (c === ">" && s[j + 1] === ">") {
      depth--;
      j += 2;
      if (depth === 0) return j;
      continue;
    }
    j++;
  }
  return fail("pdf: unterminated dictionary");
}

/** Span [start, end) of the value that follows a key ending at `i`. */
function valueSpan(s: string, i: number): [number, number] {
  let j = i;
  while (j < s.length && isWs(s.charCodeAt(j))) j++;
  const start = j;
  const c = s[j];
  if (c === "/") {
    j++;
    while (j < s.length && !isWs(s.charCodeAt(j)) && !DELIM.has(s.charCodeAt(j))) j++;
    return [start, j];
  }
  if (c === "[") {
    let depth = 0;
    while (j < s.length) {
      const d = s[j];
      if (d === "(") {
        j = skipLiteralString(s, j);
        continue;
      }
      if (d === "<" && s[j + 1] === "<") {
        j = skipDict(s, j);
        continue;
      }
      if (d === "[") depth++;
      if (d === "]") {
        depth--;
        if (depth === 0) return [start, j + 1];
      }
      j++;
    }
    return fail("pdf: unterminated array");
  }
  if (c === "<" && s[j + 1] === "<") return [start, skipDict(s, j)];
  const ref = /^\d+\s+\d+\s+R/.exec(s.slice(j, j + 40));
  if (ref) return [start, j + ref[0].length];
  while (j < s.length && !isWs(s.charCodeAt(j)) && !DELIM.has(s.charCodeAt(j))) j++;
  return [start, j];
}

type PdfObject = {
  num: number;
  gen: number;
  /** Offset of `<<` and just past the matching `>>` (only when the object is a dictionary). */
  dict?: { start: number; end: number };
  /** Raw stream data range. */
  stream?: { start: number; end: number };
};

function directLength(dictText: string): number | null {
  const m = /\/Length\s+(\d+)(?!\s+\d+\s+R)/.exec(dictText);
  return m ? Number(m[1]) : null;
}

/** Every top-level `N G obj` with its dictionary and stream data ranges. */
export function listObjects(s: string): PdfObject[] {
  const out: PdfObject[] = [];
  const re = /(\d+)\s+(\d+)\s+obj\b/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(s))) {
    const obj: PdfObject = { num: Number(m[1]), gen: Number(m[2]) };
    let j = m.index + m[0].length;
    while (j < s.length && isWs(s.charCodeAt(j))) j++;
    if (s.slice(j, j + 2) === "<<") {
      let end: number;
      try {
        end = skipDict(s, j);
      } catch {
        out.push(obj);
        continue;
      }
      obj.dict = { start: j, end };
      const after = /^\s*stream(\r\n|\n|\r)/.exec(s.slice(end, end + 32));
      if (after) {
        const dataStart = end + after[0].length;
        const len = directLength(s.slice(j, end));
        let dataEnd: number;
        if (len !== null && s.slice(dataStart + len, dataStart + len + 32).replace(/^\s+/, "").startsWith("endstream")) {
          dataEnd = dataStart + len;
        } else {
          const es = s.indexOf("endstream", dataStart);
          if (es < 0) return fail("pdf: unterminated stream");
          dataEnd = es;
          // The EOL before "endstream" is not part of the data.
          if (s[dataEnd - 1] === "\n") dataEnd--;
          if (s[dataEnd - 1] === "\r") dataEnd--;
        }
        obj.stream = { start: dataStart, end: Math.max(dataStart, dataEnd) };
        re.lastIndex = obj.stream.end;
      } else {
        re.lastIndex = end;
      }
    }
    out.push(obj);
  }
  return out;
}

function infoRefs(s: string): Set<string> {
  const refs = new Set<string>();
  const re = /\/Info\s+(\d+)\s+(\d+)\s+R/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(s))) refs.add(`${Number(m[1])} ${Number(m[2])}`);
  return refs;
}

function isMetadataDict(text: string): boolean {
  return /\/Type\s*\/Metadata\b/.test(text);
}

function isEncrypted(s: string): boolean {
  return /\/Encrypt\s*(\d+\s+\d+\s+R|<<)/.test(s);
}

/** Markers of XMP / document information that must not survive. */
export const PDF_FORBIDDEN_MARKERS = ["<x:xmpmeta", "<?xpacket", "xmlns:dc=", "xmp:CreatorTool", "pdf:Producer", "<rdf:RDF"];

function blank(out: Uint8Array, start: number, end: number): void {
  out.fill(0x20, start, end);
}

/** Blanks `/Key value` pairs (whole key + value) inside a dictionary range. */
function blankKeys(s: string, out: Uint8Array, dict: { start: number; end: number }, keys: string[]): void {
  for (const key of keys) {
    const re = new RegExp(`/${key}(?![A-Za-z0-9])`, "g");
    re.lastIndex = dict.start + 2;
    let m: RegExpExecArray | null;
    while ((m = re.exec(s)) && m.index < dict.end - 2) {
      const [, vEnd] = valueSpan(s, m.index + m[0].length);
      blank(out, m.index, vEnd);
      re.lastIndex = vEnd;
    }
  }
}

export function stripPdf(b: Uint8Array): Uint8Array {
  if (!isPdf(b)) return fail("not a pdf");
  const s = toLatin1(b);
  if (isEncrypted(s)) return fail("pdf: encrypted");
  const out = new Uint8Array(b);
  const objects = listObjects(s);
  const byRef = new Map<string, PdfObject[]>();
  for (const o of objects) {
    const k = `${o.num} ${o.gen}`;
    byRef.set(k, [...(byRef.get(k) ?? []), o]);
  }
  for (const ref of infoRefs(s)) {
    const found = (byRef.get(ref) ?? []).filter((o) => o.dict && !o.stream);
    if (found.length === 0) return fail("pdf: info dictionary not editable");
    // Every revision of the object (incremental updates keep the old copies in the file).
    for (const o of found) blank(out, o.dict!.start + 2, o.dict!.end - 2);
  }
  for (const o of objects) {
    if (!o.dict || !o.stream) continue;
    if (!isMetadataDict(s.slice(o.dict.start, o.dict.end))) continue;
    blank(out, o.stream.start, o.stream.end);
    blankKeys(s, out, o.dict, ["Filter", "DecodeParms", "DL"]);
  }
  return out;
}

/** Independent check of a stripped PDF; returns the problems found (empty = clean). */
export function auditPdf(b: Uint8Array): string[] {
  const problems: string[] = [];
  if (!isPdf(b)) return ["not a pdf"];
  const s = toLatin1(b);
  if (isEncrypted(s)) problems.push("encrypted");
  for (const marker of PDF_FORBIDDEN_MARKERS) if (s.includes(marker)) problems.push(`marker ${marker}`);
  let objects: PdfObject[];
  try {
    objects = listObjects(s);
  } catch {
    return [...problems, "unparseable"];
  }
  const refs = infoRefs(s);
  for (const ref of refs) {
    const found = objects.filter((o) => `${o.num} ${o.gen}` === ref && o.dict);
    if (found.length === 0) problems.push(`info ${ref} not found`);
    for (const o of found) {
      const inner = s.slice(o.dict!.start + 2, o.dict!.end - 2);
      if (inner.trim().length > 0) problems.push(`info ${ref} not empty`);
    }
  }
  for (const o of objects) {
    if (!o.dict || !o.stream) continue;
    const dictText = s.slice(o.dict.start, o.dict.end);
    if (!isMetadataDict(dictText)) continue;
    if (/\/Filter\b/.test(dictText)) problems.push(`metadata ${o.num} still filtered`);
    if (s.slice(o.stream.start, o.stream.end).trim().length > 0) problems.push(`metadata ${o.num} not empty`);
  }
  return problems;
}
