/**
 * GC-15 unit tests: PDF and Office (docx / xlsx / pptx) metadata removal, the file dispatcher
 * (photos, MP4, PDF, Office, text, unknown) and the dry run the app uses to decide on the
 * "can't be cleaned" warning. Every fixture is synthetic and built per test.
 */
import { strFromU8, unzipSync, zipSync, zlibSync } from "fflate";
import { describe, expect, it } from "vitest";

import { MemoryRandomAccessFile } from "@/lib/media/random-access-file";
import {
  buildJpeg,
  buildPdf,
  containsDocumentMarkers,
  containsPrivateMarkers,
  dirtyRecording,
  DOC_BODY,
  officeParts,
  patternBytes,
  zipEntryDates,
  type OfficeKind,
} from "@/lib/test/media-fixtures";

import { auditMp4 } from "./audit-mp4";
import { auditImage } from "./image";
import {
  inspectFile,
  MetadataStripError,
  sanitizeFile,
  sanitizeMedia,
  sniffFileKind,
  UncleanableFileError,
} from "./index";
import { auditOffice, isOfficeDocument, OFFICE_FORBIDDEN_MARKERS, OFFICE_MAX_ENTRIES, stripOffice } from "./office";
import { auditPdf, isPdf, PDF_FORBIDDEN_MARKERS, stripPdf } from "./pdf";

const latin1 = (b: Uint8Array) => {
  let s = "";
  for (let i = 0; i < b.length; i += 8192) s += String.fromCharCode(...b.subarray(i, i + 8192));
  return s;
};
const mem = (b: Uint8Array) => new MemoryRandomAccessFile(new Uint8Array(b));
const readAllOf = async (f: { size: number; read(o: number, n: number): Promise<Uint8Array> }) => f.read(0, f.size);
const DIRTY_MTIME = new Date(2024, 4, 6, 7, 8, 10);

function zipOffice(kind: OfficeKind, dirty: boolean): Uint8Array {
  const parts = officeParts(kind, dirty);
  const entries: Record<string, [Uint8Array, { mtime: Date }]> = {};
  for (const [k, v] of Object.entries(parts)) entries[k] = [v, { mtime: DIRTY_MTIME }];
  return zipSync(entries, { level: 6 });
}

describe("PDF metadata removal", () => {
  it.each([
    { name: "plain XMP", compressedXmp: undefined },
    { name: "compressed XMP", compressedXmp: (b: Uint8Array) => zlibSync(b) },
  ])("empties the information dictionary and the XMP stream ($name); body and length unchanged", ({ compressedXmp }) => {
    const dirty = buildPdf({ dirty: true, compressedXmp });
    expect(isPdf(dirty)).toBe(true);
    expect(containsDocumentMarkers(dirty).length).toBeGreaterThan(0);
    expect(auditPdf(dirty).length).toBeGreaterThan(0);

    const clean = stripPdf(dirty);
    expect(clean.length).toBe(dirty.length); // every xref offset stays valid
    expect(containsDocumentMarkers(clean)).toEqual([]);
    expect(containsPrivateMarkers(clean)).toEqual([]);
    for (const m of PDF_FORBIDDEN_MARKERS) expect(latin1(clean)).not.toContain(m);
    expect(auditPdf(clean)).toEqual([]);
    expect(latin1(clean)).toContain(`(${DOC_BODY}) Tj`);
    expect(latin1(clean)).toContain("/Info 6 0 R"); // the reference stays, pointing at << >>
    // Bytes outside the removed metadata are untouched (xref table, catalog, pages, content).
    const s = latin1(clean);
    expect(s.slice(s.lastIndexOf("xref"))).toBe(latin1(dirty).slice(latin1(dirty).lastIndexOf("xref")));
  });

  it("clears every revision of an incrementally updated information dictionary", () => {
    const dirty = buildPdf({ dirty: true, incremental: true });
    expect(latin1(dirty).match(/6 0 obj/g)).toHaveLength(2);
    const clean = stripPdf(dirty);
    expect(containsDocumentMarkers(clean)).toEqual([]);
    expect(auditPdf(clean)).toEqual([]);
  });

  it("a PDF without metadata passes unchanged", () => {
    const plain = buildPdf();
    expect(auditPdf(plain)).toEqual([]);
    expect(Buffer.from(stripPdf(plain)).equals(Buffer.from(plain))).toBe(true);
  });

  it("refuses encrypted PDFs and an information dictionary inside an object stream", () => {
    expect(() => stripPdf(buildPdf({ dirty: true, encrypted: true }))).toThrow(MetadataStripError);
    expect(() => stripPdf(buildPdf({ dirty: true, infoInObjectStream: true }))).toThrow(MetadataStripError);
    expect(() => stripPdf(patternBytes(500, 3))).toThrow(MetadataStripError);
  });
});

describe.each(["docx", "xlsx", "pptx"] as const)("Office metadata removal — %s", (kind) => {
  it("removes document properties, comments and comment authors; keeps the content", () => {
    const dirty = zipOffice(kind, true);
    expect(isOfficeDocument(dirty)).toBe(true);
    expect(auditOffice(dirty).length).toBeGreaterThan(0);

    const clean = stripOffice(dirty);
    const parts = unzipSync(clean);
    const names = Object.keys(parts);
    expect(names.filter((n) => n.startsWith("docProps/"))).toEqual([]);
    expect(names.filter((n) => /comment|people|persons|authors/i.test(n))).toEqual([]);
    const all = names.map((n) => strFromU8(parts[n]!)).join("\n");
    expect(containsDocumentMarkers(enc(all))).toEqual([]);
    for (const m of OFFICE_FORBIDDEN_MARKERS) expect(all).not.toContain(m);
    expect(all).toContain(DOC_BODY);
    expect(auditOffice(clean)).toEqual([]);
    // No relationship or content-type entry points at a removed part.
    expect(all).not.toMatch(/Target="[^"]*(docProps|comment|people|persons|authors)[^"]*"/i);
    expect(all).not.toMatch(/PartName="\/(docProps|[^"]*comment|[^"]*people|[^"]*persons)/i);
    // The original archive dates are gone: every entry has the fixed 1980-01-01 date.
    const dates = zipEntryDates(clean);
    expect(dates.length).toBe(names.length);
    for (const d of dates) expect(d.dosDate).toBe((0 << 9) | (1 << 5) | 1);
    expect(isOfficeDocument(clean)).toBe(true);
  });

  it("a clean package stays a valid package with the same parts", () => {
    const plain = zipOffice(kind, false);
    const clean = stripOffice(plain);
    expect(Object.keys(unzipSync(clean)).sort()).toEqual(Object.keys(unzipSync(plain)).sort());
    expect(auditOffice(clean)).toEqual([]);
  });
});

describe("Office package limits", () => {
  it("refuses a ZIP that is not an Office document and a package with too many entries", () => {
    const notOffice = zipSync({ "a.txt": enc("hello") });
    expect(isOfficeDocument(notOffice)).toBe(false);
    expect(() => stripOffice(notOffice)).toThrow(MetadataStripError);
    const many: Record<string, Uint8Array> = { ...officeParts("docx", false) };
    for (let i = 0; i <= OFFICE_MAX_ENTRIES; i++) many[`word/media/x${i}.bin`] = new Uint8Array(1);
    expect(() => stripOffice(zipSync(many, { level: 0 }))).toThrow(MetadataStripError);
  });
});

function enc(s: string): Uint8Array {
  return new TextEncoder().encode(s);
}

describe("file dispatcher (kind: file)", () => {
  it("sniffs by content, not by name or declared type", async () => {
    expect(await sniffFileKind(mem(buildJpeg({ dirty: true })), "application/octet-stream")).toBe("image");
    expect(await sniffFileKind(mem(dirtyRecording({ kind: "video" })), "application/octet-stream")).toBe("mp4");
    expect(await sniffFileKind(mem(buildPdf({ dirty: true })), "application/octet-stream")).toBe("pdf");
    expect(await sniffFileKind(mem(zipOffice("xlsx", true)), "application/zip")).toBe("office");
    expect(await sniffFileKind(mem(enc("a,b\n1,2\n")), "text/csv")).toBe("text");
    expect(await sniffFileKind(mem(enc("a,b\n1,2\n")), "application/octet-stream")).toBe("unknown");
    expect(await sniffFileKind(mem(new Uint8Array([0xff, 0xfe, 0, 1, 2])), "text/plain")).toBe("unknown");
    expect(await sniffFileKind(mem(zipSync({ "a.txt": enc("x") })), "application/zip")).toBe("unknown");
  });

  it("cleans photos, MP4, PDF and Office files sent as files; text passes as is", async () => {
    const jpeg = await readAllOf(await sanitizeFile(mem(buildJpeg({ dirty: true })), "image/jpeg", false));
    expect(containsPrivateMarkers(jpeg)).toEqual([]);
    expect(auditImage(jpeg)).toEqual([]);

    const mp4 = await sanitizeFile(mem(dirtyRecording({ kind: "video", moovFirst: true })), "video/mp4", false);
    expect(containsPrivateMarkers(await readAllOf(mp4))).toEqual([]);
    expect(await auditMp4(mp4)).toEqual([]);

    const pdf = await readAllOf(await sanitizeFile(mem(buildPdf({ dirty: true, incremental: true })), "application/pdf", false));
    expect(containsDocumentMarkers(pdf)).toEqual([]);
    expect(auditPdf(pdf)).toEqual([]);

    for (const kind of ["docx", "xlsx", "pptx"] as const) {
      const office = await readAllOf(await sanitizeFile(mem(zipOffice(kind, true)), "application/octet-stream", false));
      expect(auditOffice(office)).toEqual([]);
      const text = Object.values(unzipSync(office)).map((p) => strFromU8(p)).join("\n");
      expect(containsDocumentMarkers(enc(text))).toEqual([]);
    }

    const txt = enc("plain notes ✓\n");
    expect(Buffer.from(await readAllOf(await sanitizeFile(mem(txt), "text/plain", false))).equals(Buffer.from(txt))).toBe(true);
  });

  it("unknown or uncleanable files are refused unless the user confirmed; confirmed files are sent unchanged", async () => {
    const unknown = patternBytes(3_000, 7);
    const encrypted = buildPdf({ dirty: true, encrypted: true });
    for (const [bytes, mime] of [
      [unknown, "application/octet-stream"],
      [encrypted, "application/pdf"],
      [buildPdf({ dirty: true, infoInObjectStream: true }), "application/pdf"],
    ] as const) {
      const err = await sanitizeFile(mem(bytes), mime, false).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(UncleanableFileError);
      expect(err).toBeInstanceOf(MetadataStripError);
      const sent = await readAllOf(await sanitizeFile(mem(bytes), mime, true));
      expect(Buffer.from(sent).equals(Buffer.from(bytes))).toBe(true);
    }
  });

  it("sanitizeMedia routes kind 'file' to the file cleaner and kind 'image' only accepts photos", async () => {
    const pdf = await readAllOf(await sanitizeMedia(mem(buildPdf({ dirty: true })), "application/pdf", { kind: "file" }));
    expect(auditPdf(pdf)).toEqual([]);
    await expect(sanitizeMedia(mem(buildPdf({ dirty: true })), "image/jpeg", { kind: "image" })).rejects.toBeInstanceOf(MetadataStripError);
    // Voice / video never take the unchecked path.
    await expect(
      sanitizeMedia(mem(patternBytes(2_000, 9)), "audio/mp4", { kind: "voice", allowUnchecked: true }),
    ).rejects.toBeInstanceOf(MetadataStripError);
  });

  it("inspectFile is a dry run: says whether the warning is needed and closes the source", async () => {
    let closed = 0;
    const opener = (b: Uint8Array) => async () => {
      const f = mem(b);
      const close = f.close.bind(f);
      f.close = async () => {
        closed++;
        await close();
      };
      return f;
    };
    expect(await inspectFile(opener(buildPdf({ dirty: true })), "application/pdf")).toEqual({ cleanable: true, kind: "pdf" });
    expect(await inspectFile(opener(zipOffice("docx", true)), "application/octet-stream")).toEqual({ cleanable: true, kind: "office" });
    expect(await inspectFile(opener(enc("notes")), "text/plain")).toEqual({ cleanable: true, kind: "text" });
    const unknown = await inspectFile(opener(patternBytes(100, 1)), "application/octet-stream");
    expect(unknown.cleanable).toBe(false);
    const enc2 = await inspectFile(opener(buildPdf({ dirty: true, encrypted: true })), "application/pdf");
    expect(enc2.cleanable).toBe(false);
    expect(closed).toBeGreaterThanOrEqual(5);
  });
});
