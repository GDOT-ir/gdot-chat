import type * as ImagePicker from "expo-image-picker";
import type { ImageManipulatorContext } from "expo-image-manipulator";

import { base64ToBytes } from "@/lib/crypto/encoding";
import {
  PROFILE_PHOTO_MAX_PLAIN_BYTES,
  PROFILE_PREVIEW_MAX_BYTES,
} from "@/lib/crypto/profile-photo-crypto";
import {
  IMAGE_MAX_BYTES,
  MetadataStripError,
} from "@/lib/media/sanitize";
import {
  auditImage,
  parseJpeg,
  sniffImage,
  stripImage,
} from "@/lib/media/sanitize/image";
import type { RandomAccessFile } from "@/lib/media/random-access-file";
import { readAll } from "@/lib/media/sanitize/segmented-file";
import { withExternalActivityLockExemption } from "@/lib/session/external-activity-lock-exemption";


async function loadImagePicker() {
  return await import("expo-image-picker");
}

async function loadImageManipulator() {
  return await import("expo-image-manipulator");
}

async function defaultOpenFile(uri: string) {
  const { openExistingFile } = await import("@/lib/media/chunk-file");
  return openExistingFile(uri);
}

async function defaultDeleteFile(uri: string) {
  const { deleteLocalFile } = await import("@/lib/media/chunk-file");
  return deleteLocalFile(uri);
}

export const PROFILE_PHOTO_EDGE_PX = 512;
export const PROFILE_PHOTO_QUALITY_PRIMARY = 0.8;
export const PROFILE_PHOTO_QUALITY_FALLBACK = 0.65;
export const PROFILE_PHOTO_MAX_INPUT_PIXELS = 40_000_000;
export const PROFILE_PREVIEW_MAX_EDGE_PX = 64;

const PICKER_LOCK_EXEMPTION_MS = 300_000;
const PERMISSION_LOCK_EXEMPTION_MS = 60_000;

/**
 * Built-in square cropper options for expo-image-picker:
 * - Android: opens CropImageActivity locked to 1:1 (`aspect: [1, 1]`). Note that Android's cropper
 *   copies original EXIF/GPS into its cropped file, so mandatory re-encode + audit always runs next.
 * - iOS: crop rectangle is always square (`aspect` is ignored).
 * - Web: `allowsEditing` is unsupported, so `prepareProfilePhoto` applies an automatic center crop.
 */
export const PROFILE_PHOTO_PICKER_OPTIONS = {
  mediaTypes: ["images"] as ["images"],
  allowsEditing: true,
  aspect: [1, 1] as [number, number],
  allowsMultipleSelection: false,
  exif: false,
  base64: false,
  quality: 1,
};

export type ProfilePhotoPickOutcome =
  | { status: "picked"; uri: string; width?: number; height?: number; fileSize?: number }
  | { status: "cancelled" }
  | { status: "denied" };

export type ProfilePickerModules = {
  imagePicker: Pick<
    typeof ImagePicker,
    "launchImageLibraryAsync" | "launchCameraAsync" | "getCameraPermissionsAsync" | "requestCameraPermissionsAsync"
  >;
};

export async function pickProfilePhotoFromGallery(
  mods?: ProfilePickerModules,
): Promise<ProfilePhotoPickOutcome> {
  const imagePicker = mods?.imagePicker ?? (await loadImagePicker());
  const r = await withExternalActivityLockExemption(
    () => imagePicker.launchImageLibraryAsync(PROFILE_PHOTO_PICKER_OPTIONS),
    { maxMs: PICKER_LOCK_EXEMPTION_MS },
  );
  const a = r.canceled ? undefined : r.assets?.[0];
  if (!a) return { status: "cancelled" };
  return {
    status: "picked",
    uri: a.uri,
    width: a.width || undefined,
    height: a.height || undefined,
    fileSize: a.fileSize ?? undefined,
  };
}

export async function pickProfilePhotoFromCamera(
  mods?: ProfilePickerModules,
): Promise<ProfilePhotoPickOutcome> {
  const imagePicker = mods?.imagePicker ?? (await loadImagePicker());
  let perm = await imagePicker.getCameraPermissionsAsync();
  if (!perm.granted) {
    if (perm.canAskAgain === false) return { status: "denied" };
    perm = await withExternalActivityLockExemption(
      () => imagePicker.requestCameraPermissionsAsync(),
      { maxMs: PERMISSION_LOCK_EXEMPTION_MS },
    );
    if (!perm.granted) return { status: "denied" };
  }
  const r = await withExternalActivityLockExemption(
    () => imagePicker.launchCameraAsync(PROFILE_PHOTO_PICKER_OPTIONS),
    { maxMs: PICKER_LOCK_EXEMPTION_MS },
  );
  const a = r.canceled ? undefined : r.assets?.[0];
  if (!a) return { status: "cancelled" };
  return {
    status: "picked",
    uri: a.uri,
    width: a.width || undefined,
    height: a.height || undefined,
    fileSize: a.fileSize ?? undefined,
  };
}

export interface ProfileImageManipulator {
  /**
   * Center-crops to a square if width !== height, resizes to `edgePx × edgePx`,
   * and saves as a fresh JPEG at `quality`. Returns the saved URI and dimensions.
   */
  squareJpeg(uri: string, edgePx: number, quality: number): Promise<{ uri: string; width: number; height: number }>;
  /**
   * Generates a tiny square JPEG preview (bytes directly, deleting any temp file).
   */
  squarePreviewBytes(uri: string, edgePx: number, quality: number): Promise<Uint8Array | null>;
}

/** Computes the centered square crop rectangle for non-square images, or null if already square. */
export function computeCenterSquareCrop(
  width: number,
  height: number,
): { originX: number; originY: number; width: number; height: number } | null {
  if (width <= 0 || height <= 0 || width === height) return null;
  const side = Math.min(width, height);
  return {
    originX: Math.floor((width - side) / 2),
    originY: Math.floor((height - side) / 2),
    width: side,
    height: side,
  };
}

export const nativeProfileImageManipulator: ProfileImageManipulator = {
  async squareJpeg(uri, edgePx, quality) {
    const { ImageManipulator, SaveFormat } = await loadImageManipulator();
    const ctx = (ImageManipulator as unknown as { manipulate(source: string): ImageManipulatorContext }).manipulate(uri);
    try {
      const first = await ctx.renderAsync();
      if (first.width * first.height > PROFILE_PHOTO_MAX_INPUT_PIXELS) {
        throw new MetadataStripError("image dimensions too large");
      }
      const crop = computeCenterSquareCrop(first.width, first.height);
      if (crop) ctx.crop(crop);
      const side = Math.min(first.width, first.height);
      if (side > edgePx) {
        ctx.resize({ width: edgePx, height: edgePx });
      }
      const rendered = crop || side > edgePx ? await ctx.renderAsync() : first;
      const saved = await rendered.saveAsync({ format: SaveFormat.JPEG, compress: quality });
      return { uri: saved.uri, width: saved.width, height: saved.height };
    } finally {
      ctx.release?.();
    }
  },
  async squarePreviewBytes(uri, edgePx, quality) {
    const { ImageManipulator, SaveFormat } = await loadImageManipulator();
    const ctx = (ImageManipulator as unknown as { manipulate(source: string): ImageManipulatorContext }).manipulate(uri);
    try {
      const first = await ctx.renderAsync();
      const crop = computeCenterSquareCrop(first.width, first.height);
      if (crop) ctx.crop(crop);
      ctx.resize({ width: edgePx, height: edgePx });
      const rendered = await ctx.renderAsync();
      const saved = await rendered.saveAsync({
        format: SaveFormat.JPEG,
        compress: quality,
        base64: true,
      });
      await defaultDeleteFile(saved.uri).catch(() => undefined);
      return saved.base64 ? base64ToBytes(saved.base64) : null;
    } catch {
      return null;
    } finally {
      ctx.release?.();
    }
  },
};

export interface PreparedProfilePhoto {
  /** Cleaned, audited 512×512 (or smaller square) JPEG bytes (<= 256 KiB - 4B). */
  imageBytes: Uint8Array;
  width: number;
  height: number;
  /** Metadata-free tiny JPEG preview (~2–4 KB, <= 4 KiB) for offline/mesh, or null if unavailable. */
  previewBytes: Uint8Array | null;
}

export interface PrepareProfilePhotoDeps {
  manipulator?: ProfileImageManipulator;
  openFile?: (uri: string) => Promise<RandomAccessFile>;
  deleteFile?: (uri: string) => Promise<void>;
}

/**
 * Full preparation pipeline for outgoing profile photos:
 * 1. Check input file size <= 50 MiB.
 * 2. Center-crop fallback (if non-square) + resize to <= 512×512 + fresh JPEG re-encode.
 * 3. Lossless stripImage + independent auditImage (fail closed if any hidden metadata remains).
 * 4. Ensure <= 256 KiB - 4B (retry once at lower quality if needed).
 * 5. Produce a metadata-free 2–4 KB preview from the cleaned JPEG (stripped & audited separately).
 * 6. Delete picker's copy and all intermediate files in finally blocks.
 */
export async function prepareProfilePhoto(
  sourceUri: string,
  deps: PrepareProfilePhotoDeps = {},
): Promise<PreparedProfilePhoto> {
  const manipulator = deps.manipulator ?? nativeProfileImageManipulator;
  const open = deps.openFile ?? defaultOpenFile;
  const del = deps.deleteFile ?? defaultDeleteFile;
  const maxImageBytes = PROFILE_PHOTO_MAX_PLAIN_BYTES - 4;

  try {
    const srcFile = await open(sourceUri);
    const srcSize = srcFile.size;
    await srcFile.close().catch(() => undefined);
    if (srcSize <= 0) throw new MetadataStripError("empty image");
    if (srcSize > IMAGE_MAX_BYTES) throw new MetadataStripError("image too large");

    let cleanBytes: Uint8Array | null = null;
    let width = 0;
    let height = 0;
    let previewBytes: Uint8Array | null = null;

    for (const quality of [PROFILE_PHOTO_QUALITY_PRIMARY, PROFILE_PHOTO_QUALITY_FALLBACK]) {
      let encodedUri: string | null = null;
      try {
        const encoded = await manipulator.squareJpeg(sourceUri, PROFILE_PHOTO_EDGE_PX, quality);
        encodedUri = encoded.uri;
        width = encoded.width;
        height = encoded.height;

        const outFile = await open(encoded.uri);
        let rawBytes: Uint8Array;
        try {
          rawBytes = await readAll(outFile, IMAGE_MAX_BYTES);
        } finally {
          await outFile.close().catch(() => undefined);
        }

        const stripped = stripImage(rawBytes);
        const problems = auditImage(stripped);
        if (problems.length > 0) {
          throw new MetadataStripError(`profile photo audit failed: ${problems.join(", ")}`);
        }

        if (stripped.length <= maxImageBytes) {
          cleanBytes = stripped;
          previewBytes = await buildCleanPreview(encoded.uri, manipulator);
          break;
        }
      } finally {
        if (encodedUri) {
          await del(encodedUri).catch(() => undefined);
        }
      }
    }

    if (!cleanBytes) {
      throw new MetadataStripError("profile photo exceeds 256 KiB limit after compression");
    }

    return {
      imageBytes: cleanBytes,
      width,
      height,
      previewBytes,
    };
  } finally {
    // Always delete the picker's copy (which may still contain EXIF/GPS on Android/iOS).
    await del(sourceUri).catch(() => undefined);
  }
}

async function buildCleanPreview(
  cleanSourceUri: string,
  manipulator: ProfileImageManipulator,
): Promise<Uint8Array | null> {
  const attempts: readonly [number, number][] = [
    [48, 0.55],
    [40, 0.45],
    [32, 0.4],
  ];
  for (const [edge, quality] of attempts) {
    const raw = await manipulator.squarePreviewBytes(cleanSourceUri, edge, quality);
    if (!raw || raw.length === 0) continue;
    try {
      const stripped = stripImage(raw);
      if (stripped.length > 0 && stripped.length <= PROFILE_PREVIEW_MAX_BYTES && auditImage(stripped).length === 0) {
        return stripped;
      }
    } catch {
      // Try next smaller size.
    }
  }
  return null;
}

/** Reads width and height from a JPEG's Start-Of-Frame (SOF) marker, or null if absent/invalid. */
export function readJpegDimensions(bytes: Uint8Array): { width: number; height: number } | null {
  if (sniffImage(bytes) !== "jpeg") return null;
  try {
    const { segments } = parseJpeg(bytes);
    for (const seg of segments) {
      const m = seg.marker;
      // SOF0..SOF3, SOF5..SOF7, SOF9..SOF11, SOF13..SOF15
      const isSof =
        (m >= 0xc0 && m <= 0xc3) ||
        (m >= 0xc5 && m <= 0xc7) ||
        (m >= 0xc9 && m <= 0xcb) ||
        (m >= 0xcd && m <= 0xcf);
      if (isSof && seg.dataEnd - seg.dataStart >= 5) {
        const height = (bytes[seg.dataStart + 1]! << 8) | bytes[seg.dataStart + 2]!;
        const width = (bytes[seg.dataStart + 3]! << 8) | bytes[seg.dataStart + 4]!;
        if (width > 0 && height > 0) return { width, height };
      }
    }
  } catch {
    return null;
  }
  return null;
}

/**
 * Receiver-side validation before displaying or caching a decrypted profile photo:
 * must be a valid JPEG, <= 256 KiB, <= 512×512 px, and pass auditImage (no hidden metadata).
 */
export function validateReceivedProfilePhoto(bytes: Uint8Array): { ok: true; width: number; height: number } | { ok: false; reason: string } {
  if (bytes.length === 0 || bytes.length > PROFILE_PHOTO_MAX_PLAIN_BYTES) {
    return { ok: false, reason: "size out of range" };
  }
  if (sniffImage(bytes) !== "jpeg") {
    return { ok: false, reason: "not a JPEG" };
  }
  const dims = readJpegDimensions(bytes);
  if (!dims) return { ok: false, reason: "missing JPEG dimensions" };
  if (dims.width > PROFILE_PHOTO_EDGE_PX || dims.height > PROFILE_PHOTO_EDGE_PX) {
    return { ok: false, reason: "dimensions exceed 512x512" };
  }
  const problems = auditImage(bytes);
  if (problems.length > 0) {
    return { ok: false, reason: `metadata audit failed: ${problems.join(", ")}` };
  }
  return { ok: true, width: dims.width, height: dims.height };
}

/**
 * Receiver-side validation for a decrypted small preview:
 * must be a valid JPEG, <= 4 KiB, <= 64×64 px, and pass auditImage.
 */
export function validateReceivedProfilePreview(bytes: Uint8Array): { ok: true; width: number; height: number } | { ok: false; reason: string } {
  if (bytes.length === 0 || bytes.length > PROFILE_PREVIEW_MAX_BYTES) {
    return { ok: false, reason: "preview size out of range" };
  }
  if (sniffImage(bytes) !== "jpeg") {
    return { ok: false, reason: "preview is not a JPEG" };
  }
  const dims = readJpegDimensions(bytes);
  if (!dims) return { ok: false, reason: "missing preview JPEG dimensions" };
  if (dims.width > PROFILE_PREVIEW_MAX_EDGE_PX || dims.height > PROFILE_PREVIEW_MAX_EDGE_PX) {
    return { ok: false, reason: "preview dimensions exceed 64x64" };
  }
  const problems = auditImage(bytes);
  if (problems.length > 0) {
    return { ok: false, reason: `preview metadata audit failed: ${problems.join(", ")}` };
  }
  return { ok: true, width: dims.width, height: dims.height };
}
