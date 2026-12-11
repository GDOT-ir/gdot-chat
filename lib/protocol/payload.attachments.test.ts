/** GC-15: photo / file media descriptors — kinds, sanitized file names, inline preview limits. */
import { describe, expect, it } from "vitest";

import { bytesToBase64Url } from "@/lib/crypto/encoding";
import {
  MAX_FILE_NAME_CHARS,
  MAX_THUMBNAIL_BYTES,
  MEDIA_ALGORITHM,
  mediaPreviewLabel,
  parseSignalPlaintext,
  sanitizeFileName,
  serializeMediaPayload,
  type MediaKind,
  type MediaPayload,
} from "@/lib/protocol/payload";

function descriptor(over: Partial<MediaPayload> & Record<string, unknown> = {}): MediaPayload {
  return {
    v: 1,
    t: "media",
    kind: "image",
    attachmentId: crypto.randomUUID(),
    algorithm: MEDIA_ALGORITHM,
    size: 1000,
    chunkSize: 512,
    chunkCount: 2,
    mimeType: "image/jpeg",
    key: bytesToBase64Url(new Uint8Array(32).fill(1)),
    noncePrefix: bytesToBase64Url(new Uint8Array(8).fill(2)),
    ...over,
  } as MediaPayload;
}

function roundTrip(p: MediaPayload) {
  const parsed = parseSignalPlaintext(serializeMediaPayload(p));
  return parsed.kind === "media" ? parsed.payload : null;
}

describe("media descriptor for photos and files", () => {
  it.each(["voice", "video", "image", "file"] as MediaKind[])("accepts kind %s", (kind) => {
    expect(roundTrip(descriptor({ kind }))?.kind).toBe(kind);
  });

  it("rejects unknown kinds", () => {
    expect(roundTrip(descriptor({ kind: "sticker" as MediaKind }))).toBeNull();
  });

  it("keeps a valid preview and drops an oversized or malformed one", () => {
    const thumb = bytesToBase64Url(new Uint8Array(3000).map((_, i) => i & 0xff));
    expect(roundTrip(descriptor({ thumb }))?.thumb).toBe(thumb);
    expect(roundTrip(descriptor({ thumb: bytesToBase64Url(new Uint8Array(MAX_THUMBNAIL_BYTES + 1)) }))?.thumb).toBeUndefined();
    expect(roundTrip(descriptor({ thumb: "not base64!" }))?.thumb).toBeUndefined();
    expect(roundTrip(descriptor({ thumb: "" }))?.thumb).toBeUndefined();
    // A bad preview never makes the whole message unreadable.
    expect(roundTrip(descriptor({ thumb: "%%%" }))?.attachmentId).toBeDefined();
  });

  it("sanitizes the file name a peer sends", () => {
    expect(roundTrip(descriptor({ kind: "file", fileName: "../../etc/passwd" }))?.fileName).toBe("passwd");
    expect(roundTrip(descriptor({ kind: "file", fileName: "C:\\Users\\me\\Report.pdf" }))?.fileName).toBe("Report.pdf");
    expect(roundTrip(descriptor({ kind: "file", fileName: "evil\u202Efdp.exe" }))?.fileName).toBe("evilfdp.exe");
    expect(roundTrip(descriptor({ kind: "file", fileName: "\u0000\u0001" }))?.fileName).toBeUndefined();
    expect(roundTrip(descriptor({ kind: "file", fileName: "Notes – final (v2).docx" }))?.fileName).toBe("Notes – final (v2).docx");
  });

  it("sanitizeFileName: no directories, no leading dots, length capped with the extension kept", () => {
    expect(sanitizeFileName(".bashrc")).toBe("bashrc");
    expect(sanitizeFileName("a/b/..")).toBe("");
    expect(sanitizeFileName('we<i>rd:"na|me?*.txt')).toBe("weirdname.txt");
    const long = sanitizeFileName(`${"x".repeat(400)}.pdf`);
    expect(long.length).toBe(MAX_FILE_NAME_CHARS);
    expect(long.endsWith(".pdf")).toBe(true);
  });

  it("chat previews", () => {
    expect(mediaPreviewLabel("image")).toBe("Photo");
    expect(mediaPreviewLabel("file")).toBe("File");
    expect(mediaPreviewLabel("voice")).toBe("Voice message");
    expect(mediaPreviewLabel("video")).toBe("Video message");
  });
});
