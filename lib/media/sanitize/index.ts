/**
 * Phase 2 round 7: the single entry point used before any media is encrypted and uploaded,
 * identical for 1:1 and group sends (and for resumed uploads, which re-read the source).
 *
 *   strip → independent audit → send, or MetadataStripError (D9 = fail closed: nothing is sent,
 *   nothing is uploaded, the chat shows METADATA_STRIP_FAILED_TEXT).
 *
 * GC-15 adds files (`kind: "file"`): photos (lossless strip), MP4/MOV, PDF and Office documents
 * are cleaned and audited; plain text has no metadata container. Any other type — or a cleanable
 * type whose cleaning fails — throws UncleanableFileError, so the app can warn the user first;
 * only after the user confirms is it sent as is (`allowUnchecked`).
 */
import type { RandomAccessFile } from "../random-access-file";
import type { MediaKind } from "@/lib/protocol/payload";

import { auditMp4 } from "./audit-mp4";
import { auditImage, ROTATED_JPEG_REASON, sniffImage, stripImage } from "./image";
import { sanitizeMp4 } from "./mp4";
import { fail, MetadataStripError } from "./errors";
import { auditOffice, isOfficeDocument, stripOffice } from "./office";
import { auditPdf, isPdf, stripPdf } from "./pdf";
import { readAll, SegmentedFile } from "./segmented-file";

export { METADATA_STRIP_FAILED_TEXT, MetadataStripError } from "./errors";

export const IMAGE_MAX_BYTES = 50 * 1024 * 1024;
/** PDFs and Office documents are cleaned in memory; bigger ones count as "cannot be cleaned". */
export const DOCUMENT_CLEAN_MAX_BYTES = 50 * 1024 * 1024;

export type SanitizeOptions = {
  /** Media kind being sent; "file" enables the document cleaners and the unknown-type path. */
  kind?: MediaKind;
  /** Only for files: the user confirmed sending a type whose metadata cannot be removed. */
  allowUnchecked?: boolean;
};

export type MediaSanitizer = (
  source: RandomAccessFile,
  mimeType: string,
  opts?: SanitizeOptions,
) => Promise<RandomAccessFile>;

export const UNCLEANABLE_FILE_TEXT =
  "This file type can't be cleaned. Its hidden info (like author, device or location) may be sent with it.";

/** A file whose metadata cannot be removed: the app warns before sending it. */
export class UncleanableFileError extends MetadataStripError {
  readonly uncleanable = true;
  constructor(reason: string) {
    super(reason);
    this.name = "UncleanableFileError";
  }
}

export type FileCleanKind = "image" | "mp4" | "pdf" | "office" | "text" | "unknown";

function isMp4Mime(m: string): boolean {
  return /^(audio|video)\/(mp4|x-m4a|m4a|quicktime|3gpp|aac)$/i.test(m.trim());
}

const TEXT_MIMES = /^text\/(plain|csv|markdown|x-markdown|tab-separated-values)$/i;

function isMp4Head(head: Uint8Array): boolean {
  return head.length >= 8 && String.fromCharCode(...head.subarray(4, 8)) === "ftyp";
}

function looksLikeUtf8Text(b: Uint8Array): boolean {
  if (b.includes(0)) return false;
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(b);
    return true;
  } catch {
    // The sample may end in the middle of a multi-byte character.
    try {
      new TextDecoder("utf-8", { fatal: true }).decode(b.subarray(0, Math.max(0, b.length - 3)));
      return true;
    } catch {
      return false;
    }
  }
}

/** What kind of cleaning a file needs, from its bytes (and, for text, its declared type). */
export async function sniffFileKind(source: RandomAccessFile, mimeType: string): Promise<FileCleanKind> {
  if (source.size <= 0) return "unknown";
  const head = await source.read(0, Math.min(1024, source.size));
  if (sniffImage(head)) return "image";
  if (isMp4Head(head)) return "mp4";
  if (isPdf(head)) return "pdf";
  if (head[0] === 0x50 && head[1] === 0x4b) {
    if (source.size > DOCUMENT_CLEAN_MAX_BYTES) return "unknown";
    return isOfficeDocument(await readAll(source, DOCUMENT_CLEAN_MAX_BYTES)) ? "office" : "unknown";
  }
  if (TEXT_MIMES.test(mimeType.trim())) {
    const sample = await source.read(0, Math.min(64 * 1024, source.size));
    if (looksLikeUtf8Text(sample)) return "text";
  }
  return "unknown";
}

async function cleanDocument(
  source: RandomAccessFile,
  strip: (b: Uint8Array) => Uint8Array,
  audit: (b: Uint8Array) => string[],
): Promise<RandomAccessFile> {
  if (source.size > DOCUMENT_CLEAN_MAX_BYTES) fail("document too large to clean");
  const clean = strip(await readAll(source, DOCUMENT_CLEAN_MAX_BYTES));
  const problems = audit(clean);
  if (problems.length) fail(`audit: ${problems.join(", ")}`);
  return new SegmentedFile(source, [{ kind: "bytes", data: clean }]);
}

async function cleanByKind(source: RandomAccessFile, kind: FileCleanKind): Promise<RandomAccessFile> {
  switch (kind) {
    case "image": {
      const clean = stripImage(await readAll(source, IMAGE_MAX_BYTES));
      const problems = auditImage(clean);
      if (problems.length) fail(`audit: ${problems.join(", ")}`);
      return new SegmentedFile(source, [{ kind: "bytes", data: clean }]);
    }
    case "mp4": {
      const clean = await sanitizeMp4(source);
      const problems = await auditMp4(clean);
      if (problems.length) fail(`audit: ${problems.join(", ")}`);
      return clean;
    }
    case "pdf":
      return cleanDocument(source, stripPdf, auditPdf);
    case "office":
      return cleanDocument(source, stripOffice, auditOffice);
    case "text":
      return source;
    default:
      return fail("unknown file type");
  }
}

/** GC-15: clean any file, or refuse with UncleanableFileError (unless the user confirmed). */
export async function sanitizeFile(
  source: RandomAccessFile,
  mimeType: string,
  allowUnchecked = false,
): Promise<RandomAccessFile> {
  if (source.size <= 0) throw new MetadataStripError("empty file");
  let kind: FileCleanKind;
  try {
    kind = await sniffFileKind(source, mimeType);
  } catch {
    kind = "unknown";
  }
  try {
    return await cleanByKind(source, kind);
  } catch (e) {
    // Never fall back to sending an unsanitized rotated JPEG with EXIF/GPS even when allowUnchecked is set.
    if (e instanceof MetadataStripError && e.reason === ROTATED_JPEG_REASON) throw e;
    if (allowUnchecked) return source;
    throw new UncleanableFileError(e instanceof MetadataStripError ? e.reason : e instanceof Error ? e.message : "strip failed");
  }
}

export const sanitizeMedia: MediaSanitizer = async (source, mimeType, opts) => {
  if (opts?.kind === "file") return sanitizeFile(source, mimeType, opts.allowUnchecked === true);
  try {
    if (source.size <= 0) fail("empty file");
    const head = await source.read(0, Math.min(16, source.size));
    const image = sniffImage(head);
    if (image) {
      if (!/^image\//i.test(mimeType)) fail("file type does not match");
      const clean = stripImage(await readAll(source, IMAGE_MAX_BYTES));
      const problems = auditImage(clean);
      if (problems.length) fail(`audit: ${problems.join(", ")}`);
      return new SegmentedFile(source, [{ kind: "bytes", data: clean }]);
    }
    if (opts?.kind === "image") fail("unsupported image format");
    if (!isMp4Head(head) || !isMp4Mime(mimeType)) fail("unsupported media format");
    const clean = await sanitizeMp4(source);
    const problems = await auditMp4(clean);
    if (problems.length) fail(`audit: ${problems.join(", ")}`);
    return clean;
  } catch (e) {
    if (e instanceof MetadataStripError) throw e;
    throw new MetadataStripError(e instanceof Error ? e.message : "strip failed");
  }
};

/** Opens a source and returns its sanitized view; closes the source if sanitizing fails. */
export async function openSanitized(
  open: () => Promise<RandomAccessFile>,
  mimeType: string,
  sanitizer: MediaSanitizer = sanitizeMedia,
  opts?: SanitizeOptions,
): Promise<RandomAccessFile> {
  const source = await open();
  try {
    return await sanitizer(source, mimeType, opts);
  } catch (e) {
    await source.close().catch(() => undefined);
    throw e;
  }
}

export type FileInspection = { cleanable: true; kind: FileCleanKind } | { cleanable: false; reason: string };

/**
 * GC-15: dry run before sending a file — can its metadata be removed? Nothing is written; the
 * source is closed again. The answer decides whether the user sees the warning first.
 */
export async function inspectFile(
  open: () => Promise<RandomAccessFile>,
  mimeType: string,
): Promise<FileInspection> {
  const source = await open();
  try {
    const kind = await sniffFileKind(source, mimeType);
    const clean = await cleanByKind(source, kind);
    if (clean !== source) await clean.close().catch(() => undefined);
    return { cleanable: true, kind };
  } catch (e) {
    return { cleanable: false, reason: e instanceof MetadataStripError ? e.reason : e instanceof Error ? e.message : "unknown" };
  } finally {
    await source.close().catch(() => undefined);
  }
}
