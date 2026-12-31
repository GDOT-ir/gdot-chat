import { describe, expect, it, vi } from "vitest";
import {
  DOWNLOAD_TOKEN_HASH_HEADER,
  DOWNLOAD_TOKEN_HEADER,
  FEDERATION_ATTACHMENT_TOKEN_HEADER,
  PREVIOUS_BLOB_ID_HEADER,
  ProfilePhotoApi,
} from "./profile-photo-api";

describe("ProfilePhotoApi", () => {
  it("uploads with token hash header, downloads anonymously without auth, and preserves federation download", async () => {
    const putOctetStreamJson = vi.fn(async () => ({
      blobId: "b1",
      sizeBytes: 64,
      updatedAt: "2026-12-30T00:00:00Z",
    }));
    const getAnonymousOctetStream = vi.fn(async () => new Uint8Array([1, 2, 3]));
    const getOctetStream = vi.fn(async () => new Uint8Array([4, 5, 6]));
    const del = vi.fn(async () => undefined);

    const api = new ProfilePhotoApi({
      putOctetStreamJson,
      getAnonymousOctetStream,
      getOctetStream,
      delete: del,
    } as never);

    const bytes = new Uint8Array(64).fill(7);
    await api.upload("blob-1", bytes, "blob-0", "hash-b64");
    expect(putOctetStreamJson).toHaveBeenCalledWith(
      "/profile-photos/blob-1",
      bytes,
      expect.any(Number),
      {
        [DOWNLOAD_TOKEN_HASH_HEADER]: "hash-b64",
        [PREVIOUS_BLOB_ID_HEADER]: "blob-0",
      },
      undefined,
    );

    await api.downloadAnonymous("blob-1", "tok-anon-123");
    expect(DOWNLOAD_TOKEN_HEADER).toBe("X-Gdot-Download-Token");
    expect(FEDERATION_ATTACHMENT_TOKEN_HEADER).toBe("X-Gdot-Download-Token");
    expect(getAnonymousOctetStream).toHaveBeenCalledWith(
      "/profile-photos/blob-1/anonymous",
      expect.any(Number),
      undefined,
      { [DOWNLOAD_TOKEN_HEADER]: "tok-anon-123" },
    );

    await api.downloadFederated("peer.example", "blob-1", "tok-fed-123");
    expect(getOctetStream).toHaveBeenCalledWith(
      "/federation/profile-photos/peer.example/blob-1",
      expect.any(Number),
      undefined,
      { [FEDERATION_ATTACHMENT_TOKEN_HEADER]: "tok-fed-123" },
    );

    await api.deleteOwn();
    expect(del).toHaveBeenCalledWith("/profile-photos");
  });
});
