/**
 * GC-15: every OS screen the attachment button opens (photo picker, camera permission dialog,
 * camera, document picker) runs inside the bounded app-lock exemption (60–120 s), and only that
 * call — the exemption is open while the screen is up and closed right after, also on errors.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("expo-image-picker", () => ({}));
vi.mock("expo-document-picker", () => ({}));

import {
  CAMERA_DENIED_TEXT,
  pickFile,
  pickFromCamera,
  pickFromGallery,
  type PickerModules,
} from "@/lib/media/attachment-pickers";
import { setExternalActivityHost } from "@/lib/session/external-activity-lock-exemption";

let open = 0;
let begins: { maxMs?: number }[] = [];

beforeEach(() => {
  open = 0;
  begins = [];
  setExternalActivityHost({
    beginExternalActivity: (opts) => {
      begins.push(opts ?? {});
      open++;
      return () => {
        open--;
      };
    },
  });
});
afterEach(() => setExternalActivityHost(null));

/** A picker call that records whether an exemption was open while it ran. */
function screenCall<T>(result: T) {
  const seen: number[] = [];
  const fn = vi.fn(async () => {
    seen.push(open);
    return result;
  });
  return { fn, seen };
}

function modules(over: Partial<Record<keyof PickerModules["imagePicker"] | "getDocumentAsync", unknown>> = {}) {
  const asset = { uri: `file:///cache/ImagePicker/${crypto.randomUUID()}.jpg`, fileName: "IMG_1.HEIC", mimeType: "image/heic", width: 4032, height: 3024, type: "image", fileSize: 1234 };
  const gallery = screenCall({ canceled: false, assets: [asset] });
  const camera = screenCall({ canceled: false, assets: [{ ...asset, type: "video", mimeType: "video/mp4", duration: 4200, fileName: null }] });
  const request = screenCall({ granted: true, canAskAgain: true, status: "granted" });
  const doc = screenCall({ canceled: false, assets: [{ uri: `file:///cache/DocumentPicker/${crypto.randomUUID()}.pdf`, name: "Report.pdf", mimeType: "application/pdf", size: 99 }] });
  const mods = {
    imagePicker: {
      launchImageLibraryAsync: gallery.fn,
      launchCameraAsync: camera.fn,
      getCameraPermissionsAsync: vi.fn(async () => ({ granted: false, canAskAgain: true, status: "undetermined" })),
      requestCameraPermissionsAsync: request.fn,
      ...over,
    },
    documentPicker: { getDocumentAsync: doc.fn },
  } as unknown as PickerModules;
  return { mods, gallery, camera, request, doc };
}

const inRange = (b: { maxMs?: number }) => b.maxMs !== undefined && b.maxMs >= 60_000 && b.maxMs <= 120_000;

describe("attachment pickers and the app-lock exemption", () => {
  it("gallery: the photo picker runs inside one exemption; photos and videos; no EXIF requested", async () => {
    const m = modules();
    const out = await pickFromGallery(m.mods);
    expect(m.gallery.seen).toEqual([1]);
    expect(open).toBe(0);
    expect(begins).toHaveLength(1);
    expect(inRange(begins[0]!)).toBe(true);
    const opts = (m.gallery.fn.mock.calls[0] as unknown[])[0] as { mediaTypes: string[]; exif: boolean };
    expect(opts.mediaTypes).toEqual(["images", "videos"]);
    expect(opts.exif).toBe(false);
    expect(out).toMatchObject({ status: "picked", item: { source: "gallery", type: "image", name: "IMG_1.HEIC" } });
  });

  it("camera: permission dialog and camera each get their own exemption", async () => {
    const m = modules();
    const out = await pickFromCamera(m.mods);
    expect(m.request.seen).toEqual([1]);
    expect(m.camera.seen).toEqual([1]);
    expect(begins).toHaveLength(2);
    expect(begins.every(inRange)).toBe(true);
    expect(open).toBe(0);
    expect(out).toMatchObject({ status: "picked", item: { source: "camera", type: "video", durationMs: 4200 } });
  });

  it("camera: already allowed → no dialog; permanently denied → no screen at all", async () => {
    const allowed = modules({ getCameraPermissionsAsync: vi.fn(async () => ({ granted: true, canAskAgain: true, status: "granted" })) });
    await pickFromCamera(allowed.mods);
    expect(allowed.request.fn).not.toHaveBeenCalled();
    expect(begins).toHaveLength(1);

    begins = [];
    const denied = modules({ getCameraPermissionsAsync: vi.fn(async () => ({ granted: false, canAskAgain: false, status: "denied" })) });
    expect(await pickFromCamera(denied.mods)).toEqual({ status: "denied", message: CAMERA_DENIED_TEXT });
    expect(denied.camera.fn).not.toHaveBeenCalled();
    expect(begins).toHaveLength(0);
  });

  it("file: the document picker runs inside an exemption and copies into the app cache", async () => {
    const m = modules();
    const out = await pickFile(m.mods);
    expect(m.doc.seen).toEqual([1]);
    expect(begins).toHaveLength(1);
    expect(inRange(begins[0]!)).toBe(true);
    expect((m.doc.fn.mock.calls[0] as unknown[])[0]).toMatchObject({ copyToCacheDirectory: true, multiple: false });
    expect(out).toMatchObject({ status: "picked", item: { source: "file", type: "file", name: "Report.pdf", mimeType: "application/pdf", size: 99 } });
  });

  it("cancel → cancelled; a picker error still ends the exemption", async () => {
    const m = modules({ launchImageLibraryAsync: vi.fn(async () => ({ canceled: true, assets: null })) });
    expect(await pickFromGallery(m.mods)).toEqual({ status: "cancelled" });
    const boom = modules({
      launchImageLibraryAsync: vi.fn(async () => {
        throw new Error("picker crashed");
      }),
    });
    await expect(pickFromGallery(boom.mods)).rejects.toThrow("picker crashed");
    expect(open).toBe(0);
  });
});
