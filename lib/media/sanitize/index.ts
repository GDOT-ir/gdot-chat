/**
 * Phase 2 round 7: the single entry point used before any media is encrypted and uploaded,
 * identical for 1:1 and group sends (and for resumed uploads, which re-read the source).
 *
 *   strip → independent audit → send, or MetadataStripError (D9 = fail closed: nothing is sent,
 *   nothing is uploaded, the chat shows METADATA_STRIP_FAILED_TEXT).
 */
import type { RandomAccessFile } from "../random-access-file";

import { auditMp4 } from "./audit-mp4";
import { auditImage, sniffImage, stripImage } from "./image";
import { sanitizeMp4 } from "./mp4";
import { fail, MetadataStripError } from "./errors";
import { readAll, SegmentedFile } from "./segmented-file";

export { METADATA_STRIP_FAILED_TEXT, MetadataStripError } from "./errors";

export const IMAGE_MAX_BYTES = 50 * 1024 * 1024;

export type MediaSanitizer = (source: RandomAccessFile, mimeType: string) => Promise<RandomAccessFile>;

function isMp4Mime(m: string): boolean {
  return /^(audio|video)\/(mp4|x-m4a|m4a|quicktime|3gpp|aac)$/i.test(m.trim());
}

export const sanitizeMedia: MediaSanitizer = async (source, mimeType) => {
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
    const isMp4 = head.length >= 8 && String.fromCharCode(...head.subarray(4, 8)) === "ftyp";
    if (!isMp4 || !isMp4Mime(mimeType)) fail("unsupported media format");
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
): Promise<RandomAccessFile> {
  const source = await open();
  try {
    return await sanitizer(source, mimeType);
  } catch (e) {
    await source.close().catch(() => undefined);
    throw e;
  }
}
