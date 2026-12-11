/**
 * GC-15: re-encode photos before sending. Decoding applies the EXIF orientation (the photo is
 * turned the right way up), and the new JPEG is written without any EXIF / GPS / XMP / maker
 * data. The existing lossless strip + audit then runs on the result as a second check.
 */
import { ImageManipulator, SaveFormat, type ImageManipulatorContext } from "expo-image-manipulator";

import { base64ToBytes } from "@/lib/crypto/encoding";
import { deleteLocalFile } from "@/lib/media/chunk-file";

export type ReencodedImage = { uri: string; width: number; height: number };

export type ImageProcessor = {
  /** Re-encode as JPEG, longest edge ≤ maxEdge (never upscaled). */
  reencode(uri: string, maxEdge: number, quality: number): Promise<ReencodedImage>;
  /** Small JPEG preview bytes (longest edge ≤ maxEdge), or null when it cannot be made. */
  thumbnail(uri: string, maxEdge: number, quality: number): Promise<Uint8Array | null>;
};

function fit(width: number, height: number, maxEdge: number): { width?: number; height?: number } | null {
  if (width <= 0 || height <= 0 || Math.max(width, height) <= maxEdge) return null;
  return width >= height ? { width: maxEdge } : { height: maxEdge };
}

// tsconfig's moduleSuffixes resolve the .web typings (a class); on device it is the module instance.
const Manipulator = ImageManipulator as unknown as { manipulate(source: string): ImageManipulatorContext };

export const nativeImageProcessor: ImageProcessor = {
  async reencode(uri, maxEdge, quality) {
    const ctx = Manipulator.manipulate(uri);
    try {
      const first = await ctx.renderAsync();
      const size = fit(first.width, first.height, maxEdge);
      const img = size ? await ctx.resize(size).renderAsync() : first;
      const saved = await img.saveAsync({ format: SaveFormat.JPEG, compress: quality });
      return { uri: saved.uri, width: saved.width, height: saved.height };
    } finally {
      ctx.release?.();
    }
  },
  async thumbnail(uri, maxEdge, quality) {
    const ctx = Manipulator.manipulate(uri);
    try {
      const first = await ctx.renderAsync();
      const size = fit(first.width, first.height, maxEdge);
      const img = size ? await ctx.resize(size).renderAsync() : first;
      const saved = await img.saveAsync({ format: SaveFormat.JPEG, compress: quality, base64: true });
      // Only the bytes are kept (inside SQLCipher / the encrypted descriptor), not the file.
      await deleteLocalFile(saved.uri);
      return saved.base64 ? base64ToBytes(saved.base64) : null;
    } catch {
      return null;
    } finally {
      ctx.release?.();
    }
  },
};
