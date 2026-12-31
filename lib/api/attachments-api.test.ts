import { describe, expect, it, vi } from "vitest";
import {
  ATTACHMENT_DOWNLOAD_TOKEN_HASH_HEADER,
  ATTACHMENT_DOWNLOAD_TOKEN_HEADER,
  AttachmentsApi,
} from "./attachments-api";
import { SealedSenderApi } from "./sealed-sender-api";

describe("AttachmentsApi & SealedSenderApi anonymous attachment downloads", () => {
  it("sends X-Gdot-Download-Token-Hash on create and downloads chunks anonymously without auth", async () => {
    const postPriority = vi.fn(async () => ({
      attachmentId: "att-1",
      chunkSizeBytes: 524288,
      chunkCount: 1,
      expiresAt: "2026-12-31T12:00:00Z",
    }));
    const putOctetStream = vi.fn(async () => undefined);
    const getAnonymousOctetStream = vi.fn(async () => new Uint8Array([9, 8, 7]));
    const get = vi.fn(async () => ({
      attachmentId: "att-1",
      status: "Ready",
      chunkCount: 1,
      uploadedChunks: [0],
      expiresAt: "2026-12-31T12:00:00Z",
    }));
    const postNoContent = vi.fn(async () => undefined);
    const del = vi.fn(async () => undefined);

    const api = new AttachmentsApi({
      postPriority,
      putOctetStream,
      getAnonymousOctetStream,
      get,
      postNoContent,
      delete: del,
    } as never);

    await api.create(
      { recipientUserId: "u-2", sizeBytes: 128 },
      "hash-b64-value",
    );
    expect(postPriority).toHaveBeenCalledWith(
      "/attachments",
      { recipientUserId: "u-2", sizeBytes: 128 },
      { [ATTACHMENT_DOWNLOAD_TOKEN_HASH_HEADER]: "hash-b64-value" },
    );

    const chunk = await api.getAnonymousChunk("att-1", 0, "tok-b64-value");
    expect(Array.from(chunk)).toEqual([9, 8, 7]);
    expect(getAnonymousOctetStream).toHaveBeenCalledWith(
      "/attachments/att-1/chunks/0/anonymous",
      expect.any(Number),
      undefined,
      { [ATTACHMENT_DOWNLOAD_TOKEN_HEADER]: "tok-b64-value" },
    );
  });

  it("sends X-Gdot-Download-Token-Hash on sealed anonymous attachment create", async () => {
    const postAnonymous = vi.fn(async () => ({
      attachmentId: "att-anon-1",
      chunkSizeBytes: 524288,
      chunkCount: 1,
      expiresAt: "2026-12-31T12:00:00Z",
    }));
    const api = new SealedSenderApi({ postAnonymous } as never);

    await api.createAnonymousAttachment(
      "upload-tok-1",
      { recipientUserId: "u-2", sizeBytes: 64 },
      "hash-anon-b64",
    );
    expect(postAnonymous).toHaveBeenCalledWith(
      "/sealed/attachments",
      { recipientUserId: "u-2", sizeBytes: 64 },
      {
        "X-Gdot-Upload-Token": "upload-tok-1",
        "X-Gdot-Download-Token-Hash": "hash-anon-b64",
      },
    );
  });
});
