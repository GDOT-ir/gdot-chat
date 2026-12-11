/**
 * GC-15: the attachment button's three sources. Every OS screen the app opens here (photo
 * picker, camera permission dialog, camera, document picker) sends the app to the background for
 * one round trip, so each launch runs inside the bounded app-lock exemption — the "Immediately"
 * lock does not fire while the user is choosing, and a real trip to the home screen still locks
 * (see lib/session/external-activity-lock-exemption.ts). Nothing here reads or keeps EXIF: the
 * picked file is cleaned before it is sent (lib/media/prepare-attachment.ts).
 */
import * as DocumentPicker from "expo-document-picker";
import * as ImagePicker from "expo-image-picker";

import { withExternalActivityLockExemption } from "@/lib/session/external-activity-lock-exemption";

/** Choosing a photo or file can take a while; still inside the 120 s hard ceiling. */
export const PICKER_LOCK_EXEMPTION_MS = 120_000;
/** The camera permission dialog (its own background round trip). */
export const PERMISSION_LOCK_EXEMPTION_MS = 60_000;

export type PickedAttachment = {
  source: "gallery" | "camera" | "file";
  /** What the picker says it is; the bytes decide how it is cleaned. */
  type: "image" | "video" | "file";
  uri: string;
  name: string;
  mimeType: string;
  size?: number;
  width?: number;
  height?: number;
  durationMs?: number;
};

export type PickOutcome =
  | { status: "picked"; item: PickedAttachment }
  | { status: "cancelled" }
  | { status: "denied"; message: string };

export type PickerModules = {
  imagePicker: Pick<
    typeof ImagePicker,
    "launchImageLibraryAsync" | "launchCameraAsync" | "getCameraPermissionsAsync" | "requestCameraPermissionsAsync"
  >;
  documentPicker: Pick<typeof DocumentPicker, "getDocumentAsync">;
};

const defaultModules: PickerModules = { imagePicker: ImagePicker, documentPicker: DocumentPicker };

export const CAMERA_DENIED_TEXT = "Camera access is off. Turn it on in Settings to take photos and videos.";

const IMAGE_OPTIONS: ImagePicker.ImagePickerOptions = {
  mediaTypes: ["images", "videos"],
  allowsEditing: false,
  allowsMultipleSelection: false,
  // The original bytes are re-encoded / cleaned anyway; never ask the picker for EXIF.
  exif: false,
  base64: false,
  quality: 1,
};

function lastSegment(uri: string): string {
  const clean = uri.split(/[?#]/)[0] ?? uri;
  const seg = clean.split("/").pop() ?? "";
  try {
    return decodeURIComponent(seg);
  } catch {
    return seg;
  }
}

function fromImageAsset(source: "gallery" | "camera", a: ImagePicker.ImagePickerAsset): PickedAttachment {
  const isVideo = a.type === "video" || (a.mimeType ?? "").startsWith("video/");
  const mimeType = a.mimeType || (isVideo ? "video/mp4" : "image/jpeg");
  return {
    source,
    type: isVideo ? "video" : "image",
    uri: a.uri,
    name: a.fileName || lastSegment(a.uri) || (isVideo ? "video.mp4" : "photo.jpg"),
    mimeType,
    size: a.fileSize ?? undefined,
    width: a.width || undefined,
    height: a.height || undefined,
    durationMs: isVideo && a.duration ? Math.round(a.duration) : undefined,
  };
}

function imageOutcome(source: "gallery" | "camera", r: ImagePicker.ImagePickerResult): PickOutcome {
  const a = r.canceled ? undefined : r.assets?.[0];
  return a ? { status: "picked", item: fromImageAsset(source, a) } : { status: "cancelled" };
}

/** Gallery: photos and videos (Android photo picker — needs no storage permission). */
export async function pickFromGallery(mods: PickerModules = defaultModules): Promise<PickOutcome> {
  const r = await withExternalActivityLockExemption(() => mods.imagePicker.launchImageLibraryAsync(IMAGE_OPTIONS), {
    maxMs: PICKER_LOCK_EXEMPTION_MS,
  });
  return imageOutcome("gallery", r);
}

/** Camera: take a photo or video. Asks for the camera permission first only when needed. */
export async function pickFromCamera(mods: PickerModules = defaultModules): Promise<PickOutcome> {
  let perm = await mods.imagePicker.getCameraPermissionsAsync();
  if (!perm.granted) {
    if (perm.canAskAgain === false) return { status: "denied", message: CAMERA_DENIED_TEXT };
    // The permission dialog is its own background round trip, so its own exemption.
    perm = await withExternalActivityLockExemption(() => mods.imagePicker.requestCameraPermissionsAsync(), {
      maxMs: PERMISSION_LOCK_EXEMPTION_MS,
    });
    if (!perm.granted) return { status: "denied", message: CAMERA_DENIED_TEXT };
  }
  const r = await withExternalActivityLockExemption(() => mods.imagePicker.launchCameraAsync(IMAGE_OPTIONS), {
    maxMs: PICKER_LOCK_EXEMPTION_MS,
  });
  return imageOutcome("camera", r);
}

/** File: any document. Copied into the app's cache so it can be read (and is deleted after sending). */
export async function pickFile(mods: PickerModules = defaultModules): Promise<PickOutcome> {
  const r = await withExternalActivityLockExemption(
    () => mods.documentPicker.getDocumentAsync({ type: "*/*", copyToCacheDirectory: true, multiple: false }),
    { maxMs: PICKER_LOCK_EXEMPTION_MS },
  );
  const a = r.canceled ? undefined : r.assets?.[0];
  if (!a) return { status: "cancelled" };
  return {
    status: "picked",
    item: {
      source: "file",
      type: "file",
      uri: a.uri,
      name: a.name || lastSegment(a.uri) || "file",
      mimeType: a.mimeType || "application/octet-stream",
      size: a.size ?? undefined,
    },
  };
}
