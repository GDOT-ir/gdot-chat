/**
 * GC-15: turn what the user picked into what MediaTransferService sends — the same for 1:1 and
 * group chats.
 *
 *  - Photos: re-encoded (turned upright, longest edge ≤ 2048 px, JPEG, no EXIF / GPS / XMP) and a
 *    small preview made from the clean copy; the picker's original copy is deleted right away.
 *    MediaTransferService then runs the lossless strip + audit on the clean JPEG (second check).
 *  - Videos: sent as video; the MP4/MOV sanitizer + audit runs in MediaTransferService.
 *  - Files: a dry run decides whether the metadata can be removed (PDF, Office, photos, MP4/MOV,
 *    plain text). If not, the caller must warn the user and only send with `allowUnchecked`.
 * Original file names are kept (sanitized); a re-encoded photo gets the .jpg extension.
 */
import { deleteLocalFile, openExistingFile } from "@/lib/media/chunk-file";
import type { PickedAttachment } from "@/lib/media/attachment-pickers";
import type { ImageProcessor } from "@/lib/media/image-processor";
import type { RandomAccessFile } from "@/lib/media/random-access-file";
import { IMAGE_MAX_BYTES, inspectFile, METADATA_STRIP_FAILED_TEXT, type FileInspection } from "@/lib/media/sanitize";
import { isRotatedJpeg, sniffImage } from "@/lib/media/sanitize/image";
import { readAll } from "@/lib/media/sanitize/segmented-file";
import { MAX_THUMBNAIL_BYTES, sanitizeFileName } from "@/lib/protocol/payload";
import type { OutgoingMediaInput } from "@/lib/session/sync-service";

import { t } from "@/lib/i18n";
export const IMAGE_MAX_EDGE = 2048;
export const IMAGE_QUALITY = 0.85;
/** Full-resolution high-quality re-encode used only when a rotated JPEG is sent as a file. */
export const FILE_IMAGE_MAX_EDGE = Number.MAX_SAFE_INTEGER;
export const FILE_IMAGE_QUALITY = 0.95;
export const THUMBNAIL_MAX_EDGE = 96;
/** Largest attachment the app sends (the upload keeps the encrypted chunks in memory). */
export const ATTACHMENT_MAX_BYTES = 100 * 1024 * 1024;
export const ATTACHMENT_TOO_LARGE_TEXT = t("media.fileTooLarge");

export type PreparedAttachment =
  | { status: "ready"; input: OutgoingMediaInput; inspection?: FileInspection }
  | { status: "needs_confirmation"; input: OutgoingMediaInput; reason: string }
  | { status: "rejected"; message: string };

export type PrepareDeps = {
  images: ImageProcessor;
  open?: (uri: string) => Promise<RandomAccessFile>;
  deleteFile?: (uri: string) => Promise<void>;
};

/** "IMG_1234.HEIC" → "IMG_1234.jpg" (the re-encoded photo is a JPEG). */
export function jpegName(name: string): string {
  const clean = sanitizeFileName(name) || "photo";
  const dot = clean.lastIndexOf(".");
  return `${dot > 0 ? clean.slice(0, dot) : clean}.jpg`;
}

async function makeThumbnail(images: ImageProcessor, uri: string): Promise<Uint8Array | undefined> {
  for (const [edge, quality] of [
    [THUMBNAIL_MAX_EDGE, 0.5],
    [64, 0.35],
  ] as const) {
    const t = await images.thumbnail(uri, edge, quality).catch(() => null);
    if (t && t.byteLength > 0 && t.byteLength <= MAX_THUMBNAIL_BYTES) return t;
  }
  return undefined;
}

export async function prepareAttachment(picked: PickedAttachment, deps: PrepareDeps): Promise<PreparedAttachment> {
  const open = deps.open ?? openExistingFile;
  const del = deps.deleteFile ?? deleteLocalFile;

  if (picked.size !== undefined && picked.size > ATTACHMENT_MAX_BYTES) {
    await del(picked.uri).catch(() => undefined);
    return { status: "rejected", message: ATTACHMENT_TOO_LARGE_TEXT };
  }

  if (picked.type === "image") {
    let clean;
    try {
      clean = await deps.images.reencode(picked.uri, IMAGE_MAX_EDGE, IMAGE_QUALITY);
    } finally {
      // The picker's copy still has the camera's EXIF / GPS: never keep it.
      await del(picked.uri).catch(() => undefined);
    }
    const thumbnail = await makeThumbnail(deps.images, clean.uri);
    return {
      status: "ready",
      input: {
        uri: clean.uri,
        kind: "image",
        mimeType: "image/jpeg",
        fileName: jpegName(picked.name),
        width: clean.width,
        height: clean.height,
        thumbnail,
      },
    };
  }

  if (picked.type === "video") {
    const f = await open(picked.uri);
    const videoSize = f.size;
    await f.close().catch(() => undefined);
    if (videoSize > ATTACHMENT_MAX_BYTES) {
      await del(picked.uri).catch(() => undefined);
      return { status: "rejected", message: ATTACHMENT_TOO_LARGE_TEXT };
    }
    return {
      status: "ready",
      input: {
        uri: picked.uri,
        kind: "video",
        mimeType: /quicktime|mov/i.test(picked.mimeType) ? "video/quicktime" : "video/mp4",
        fileName: sanitizeFileName(picked.name) || undefined,
        durationMs: picked.durationMs,
        width: picked.width,
        height: picked.height,
      },
    };
  }

  const file = await open(picked.uri);
  const size = file.size;
  let rotatedJpeg = false;
  try {
    if (size > 0 && size <= IMAGE_MAX_BYTES) {
      const head = await file.read(0, Math.min(16, size));
      if (sniffImage(head) === "jpeg") {
        rotatedJpeg = isRotatedJpeg(await readAll(file, IMAGE_MAX_BYTES));
      }
    }
  } finally {
    await file.close().catch(() => undefined);
  }
  if (size <= 0) {
    await del(picked.uri).catch(() => undefined);
    return { status: "rejected", message: t("media.fileEmpty") };
  }
  if (size > ATTACHMENT_MAX_BYTES) {
    await del(picked.uri).catch(() => undefined);
    return { status: "rejected", message: ATTACHMENT_TOO_LARGE_TEXT };
  }
  const input: OutgoingMediaInput = {
    uri: picked.uri,
    kind: "file",
    mimeType: picked.mimeType || "application/octet-stream",
    fileName: sanitizeFileName(picked.name) || "file",
  };
  if (rotatedJpeg) {
    // FEAT-10: bake EXIF orientation into pixels at full resolution so the lossless strip + audit
    // succeeds without ever falling back to sending unsanitized EXIF/GPS.
    let clean;
    try {
      clean = await deps.images.reencode(picked.uri, FILE_IMAGE_MAX_EDGE, FILE_IMAGE_QUALITY);
    } finally {
      await del(picked.uri).catch(() => undefined);
    }
    const reencodedFile = await open(clean.uri);
    const reencodedSize = reencodedFile.size;
    await reencodedFile.close().catch(() => undefined);
    if (reencodedSize > ATTACHMENT_MAX_BYTES) {
      await del(clean.uri).catch(() => undefined);
      return { status: "rejected", message: ATTACHMENT_TOO_LARGE_TEXT };
    }
    input.uri = clean.uri;
    input.mimeType = "image/jpeg";
    const inspection = await inspectFile(() => open(input.uri), input.mimeType);
    if (!inspection.cleanable) {
      await del(clean.uri).catch(() => undefined);
      return { status: "rejected", message: METADATA_STRIP_FAILED_TEXT };
    }
    return { status: "ready", input, inspection };
  }
  const inspection = await inspectFile(() => open(picked.uri), input.mimeType);
  if (!inspection.cleanable) return { status: "needs_confirmation", input, reason: inspection.reason };
  return { status: "ready", input, inspection };
}
