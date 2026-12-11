/**
 * GC-15: remove document properties and comments from Office Open XML files (.docx, .xlsx,
 * .pptx) — the formats are ZIP packages of XML parts.
 *
 * Removed parts (and every relationship / content-type entry that points at them):
 *  - docProps/*            core (author, last modified by, dates, title…), app (company, editing
 *                          time, template, app version), custom properties, embedded thumbnail;
 *  - comments + authors    word/comments*.xml, word/people.xml; xl/comments*.xml,
 *                          xl/threadedComments/*, xl/persons/*; ppt/comments/*,
 *                          ppt/commentAuthors.xml, ppt/authors.xml;
 * and the comment anchors that referenced them (w:commentRangeStart/End, w:commentReference,
 * p188:commentRel). The package is written again with fixed entry dates and no ZIP comment or
 * extra fields, so no timestamps of the original archive survive. Content parts are unchanged.
 */
import { unzipSync, zipSync, type Unzipped } from "fflate";

import { fail } from "./errors";

/** Limits against ZIP bombs (the whole package is processed in memory). */
export const OFFICE_MAX_ENTRIES = 5_000;
export const OFFICE_MAX_UNPACKED_BYTES = 256 * 1024 * 1024;

/** 1980-01-01, the earliest ZIP date: every rewritten entry gets it. */
const FIXED_MTIME = new Date(1980, 0, 1, 0, 0, 0);

const MAIN_PARTS = ["word/document.xml", "xl/workbook.xml", "ppt/presentation.xml"];

const REMOVED_PART_PATTERNS: RegExp[] = [
  /^docProps\//i,
  /^word\/(comments|commentsExtended|commentsIds|commentsExtensible|people)\.xml$/i,
  /^xl\/comments\d*\.xml$/i,
  /^xl\/threadedComments\//i,
  /^xl\/persons\//i,
  /^ppt\/comments\//i,
  /^ppt\/commentAuthors\.xml$/i,
  /^ppt\/authors\.xml$/i,
];

/** XML anchors of removed comments, per part. */
const ANCHOR_PATTERNS: RegExp[] = [
  /<w:commentRangeStart\b[^>]*\/>/g,
  /<w:commentRangeEnd\b[^>]*\/>/g,
  /<w:commentReference\b[^>]*\/>/g,
  /<p188:commentRel\b[^>]*\/>/g,
];

/** Things that must not be found anywhere in a cleaned package. */
export const OFFICE_FORBIDDEN_MARKERS = ["<cp:coreProperties", "<dc:creator", "<cp:lastModifiedBy", "<Properties xmlns=\"http://schemas.openxmlformats.org/officeDocument/2006/extended-properties\"", "w:commentReference", "<p188:commentRel"];

const PK = [0x50, 0x4b, 0x03, 0x04];

function isZip(b: Uint8Array): boolean {
  return b.length > 4 && PK.every((v, i) => b[i] === v);
}

function readZip(b: Uint8Array): Unzipped {
  let entries = 0;
  let total = 0;
  try {
    return unzipSync(b, {
      filter: (f) => {
        entries++;
        total += f.originalSize;
        if (entries > OFFICE_MAX_ENTRIES || total > OFFICE_MAX_UNPACKED_BYTES) {
          throw new RangeError("office: package too large");
        }
        return true;
      },
    });
  } catch (e) {
    if (e instanceof RangeError) return fail(e.message);
    return fail("office: unreadable package");
  }
}

/** True for a ZIP that is an Office Open XML document (Word, Excel or PowerPoint). */
export function isOfficeDocument(b: Uint8Array): boolean {
  if (!isZip(b)) return false;
  try {
    const names = new Set(Object.keys(readZip(b)));
    return names.has("[Content_Types].xml") && MAIN_PARTS.some((p) => names.has(p));
  } catch {
    return false;
  }
}

function isRemoved(name: string): boolean {
  return REMOVED_PART_PATTERNS.some((re) => re.test(name));
}

const dec = new TextDecoder();
const enc = new TextEncoder();

/** "word/_rels/document.xml.rels" → "word/" (the folder its relative targets start from). */
function relsBase(relsName: string): string {
  const m = /^(.*?)_rels\/[^/]*\.rels$/.exec(relsName);
  return m ? m[1]! : "";
}

function resolveTarget(base: string, target: string): string {
  const raw = target.startsWith("/") ? target.slice(1) : base + target;
  const out: string[] = [];
  for (const seg of raw.split("/")) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") out.pop();
    else out.push(seg);
  }
  return decodeURIComponent(out.join("/"));
}

function stripRels(xml: string, base: string, gone: Set<string>): string {
  return xml.replace(/<Relationship\b[^>]*?\/>/g, (rel) => {
    if (/TargetMode\s*=\s*"External"/.test(rel)) return rel;
    const t = /Target\s*=\s*"([^"]*)"/.exec(rel);
    if (!t) return rel;
    return gone.has(resolveTarget(base, t[1]!).toLowerCase()) ? "" : rel;
  });
}

function stripContentTypes(xml: string, gone: Set<string>): string {
  return xml.replace(/<Override\b[^>]*?\/>/g, (o) => {
    const p = /PartName\s*=\s*"([^"]*)"/.exec(o);
    if (!p) return o;
    return gone.has(resolveTarget("", p[1]!).toLowerCase()) ? "" : o;
  });
}

export function stripOffice(b: Uint8Array): Uint8Array {
  if (!isZip(b)) return fail("office: not a zip");
  const files = readZip(b);
  const names = Object.keys(files);
  if (!names.includes("[Content_Types].xml") || !MAIN_PARTS.some((p) => names.includes(p))) {
    return fail("office: not an office document");
  }
  const gone = new Set<string>();
  for (const n of names) if (isRemoved(n)) gone.add(n.toLowerCase());
  // A removed part's own relationships go with it.
  for (const n of names) {
    const m = /^(.*?)_rels\/([^/]+)\.rels$/.exec(n);
    if (m && gone.has(`${m[1]}${m[2]}`.toLowerCase())) gone.add(n.toLowerCase());
  }
  const out: Record<string, [Uint8Array, { mtime: Date; level: 0 | 6 }]> = {};
  for (const n of names) {
    if (gone.has(n.toLowerCase())) continue;
    let data = files[n]!;
    if (n === "[Content_Types].xml") {
      data = enc.encode(stripContentTypes(dec.decode(data), gone));
    } else if (n.endsWith(".rels")) {
      data = enc.encode(stripRels(dec.decode(data), relsBase(n), gone));
    } else if (n.endsWith(".xml")) {
      const xml = dec.decode(data);
      if (ANCHOR_PATTERNS.some((re) => xml.search(re) >= 0)) {
        data = enc.encode(ANCHOR_PATTERNS.reduce((acc, re) => acc.replace(re, ""), xml));
      }
    }
    out[n] = [data, { mtime: FIXED_MTIME, level: 6 }];
  }
  return zipSync(out, { mtime: FIXED_MTIME });
}

/** Independent check of a cleaned package; returns the problems found (empty = clean). */
export function auditOffice(b: Uint8Array): string[] {
  const problems: string[] = [];
  let files: Unzipped;
  try {
    files = readZip(b);
  } catch {
    return ["unreadable package"];
  }
  const names = Object.keys(files);
  for (const n of names) if (isRemoved(n)) problems.push(`part ${n}`);
  for (const n of names) {
    if (!n.endsWith(".xml") && !n.endsWith(".rels")) continue;
    const xml = dec.decode(files[n]!);
    for (const marker of OFFICE_FORBIDDEN_MARKERS) if (xml.includes(marker)) problems.push(`${n}: ${marker}`);
    if (n.endsWith(".rels")) {
      for (const rel of xml.match(/<Relationship\b[^>]*?\/>/g) ?? []) {
        if (/TargetMode\s*=\s*"External"/.test(rel)) continue;
        const t = /Target\s*=\s*"([^"]*)"/.exec(rel);
        if (!t) continue;
        const target = resolveTarget(relsBase(n), t[1]!);
        if (isRemoved(target)) problems.push(`${n}: link to ${target}`);
      }
    }
    if (n === "[Content_Types].xml") {
      for (const o of xml.match(/<Override\b[^>]*?\/>/g) ?? []) {
        const p = /PartName\s*=\s*"([^"]*)"/.exec(o);
        if (p && isRemoved(resolveTarget("", p[1]!))) problems.push(`content type for ${p[1]}`);
      }
    }
  }
  return problems;
}
