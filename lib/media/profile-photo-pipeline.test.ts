import { describe, expect, it } from "vitest";
import { MemoryRandomAccessFile } from "@/lib/media/random-access-file";
import { auditImage } from "@/lib/media/sanitize/image";
import {
  computeCenterSquareCrop,
  prepareProfilePhoto,
  PROFILE_PHOTO_PICKER_OPTIONS,
  validateReceivedProfilePhoto,
  validateReceivedProfilePreview,
} from "./profile-photo-pipeline";

function makeMinimalJpeg(width = 64, height = 64, withExif = false): Uint8Array {
  const soi = [0xff, 0xd8];
  const app0 = [0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00];
  const exif = withExif
    ? [0xff, 0xe1, 0x00, 0x10, 0x45, 0x78, 0x69, 0x66, 0x00, 0x00, 0x4d, 0x4d, 0x00, 0x2a, 0x00, 0x00, 0x00, 0x08]
    : [];
  const sof0 = [
    0xff, 0xc0, 0x00, 0x0b, 0x08,
    (height >> 8) & 0xff, height & 0xff,
    (width >> 8) & 0xff, width & 0xff,
    0x01, 0x01, 0x11, 0x00,
  ];
  const sos = [0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3f, 0x00, 0x00];
  const eoi = [0xff, 0xd9];
  return new Uint8Array([...soi, ...app0, ...exif, ...sof0, ...sos, ...eoi]);
}


describe("profile-photo-pipeline", () => {
  it("configures built-in 1:1 square cropper without EXIF", () => {
    expect(PROFILE_PHOTO_PICKER_OPTIONS.allowsEditing).toBe(true);
    expect(PROFILE_PHOTO_PICKER_OPTIONS.aspect).toEqual([1, 1]);
    expect(PROFILE_PHOTO_PICKER_OPTIONS.allowsMultipleSelection).toBe(false);
    expect(PROFILE_PHOTO_PICKER_OPTIONS.exif).toBe(false);
  });

  it("computes center square crop for non-square dimensions and null for square", () => {
    expect(computeCenterSquareCrop(1000, 500)).toEqual({ originX: 250, originY: 0, width: 500, height: 500 });
    expect(computeCenterSquareCrop(400, 800)).toEqual({ originX: 0, originY: 200, width: 400, height: 400 });
    expect(computeCenterSquareCrop(512, 512)).toBeNull();
  });

  it("strips EXIF from cropped input, audits full & preview images, and deletes temp files", async () => {
    const exifJpeg = makeMinimalJpeg(512, 512, true);
    const previewJpeg = makeMinimalJpeg(48, 48, true);
    const files = new Map<string, Uint8Array>([
      ["file:///picker/orig.jpg", exifJpeg],
      ["file:///tmp/reencoded.jpg", exifJpeg],
    ]);
    const deleted: string[] = [];

    const prepared = await prepareProfilePhoto("file:///picker/orig.jpg", {
      manipulator: {
        squareJpeg: async () => ({ uri: "file:///tmp/reencoded.jpg", width: 512, height: 512 }),
        squarePreviewBytes: async () => previewJpeg,
      },
      openFile: async (uri) => new MemoryRandomAccessFile(files.get(uri) ?? new Uint8Array(0)),
      deleteFile: async (uri) => {
        deleted.push(uri);
        files.delete(uri);
      },
    });

    expect(auditImage(prepared.imageBytes)).toEqual([]);
    expect(validateReceivedProfilePhoto(prepared.imageBytes).ok).toBe(true);
    expect(prepared.previewBytes).not.toBeNull();
    expect(prepared.previewBytes!.length).toBeLessThanOrEqual(4096);
    expect(auditImage(prepared.previewBytes!)).toEqual([]);
    expect(validateReceivedProfilePreview(prepared.previewBytes!).ok).toBe(true);
    expect(deleted).toContain("file:///picker/orig.jpg");
    expect(deleted).toContain("file:///tmp/reencoded.jpg");
  });

  it("rejects received photos with EXIF, >512x512 dimensions, or non-JPEG magic", () => {
    expect(validateReceivedProfilePhoto(makeMinimalJpeg(512, 512, true)).ok).toBe(false);
    expect(validateReceivedProfilePhoto(makeMinimalJpeg(600, 512, false)).ok).toBe(false);
    expect(validateReceivedProfilePhoto(new Uint8Array([0x89, 0x50, 0x4e, 0x47])).ok).toBe(false);
    expect(validateReceivedProfilePreview(makeMinimalJpeg(128, 128, false)).ok).toBe(false);
  });
});
