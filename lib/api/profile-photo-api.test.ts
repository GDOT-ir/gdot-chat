import { describe, expect, it, vi } from "vitest";
import {
  FEDERATION_ATTACHMENT_TOKEN_HEADER,
  PREVIOUS_BLOB_ID_HEADER,
  ProfilePhotoApi,
} from "./profile-photo-api";

describe("ProfilePhotoApi", () => {
  it("calls dedicated profile-photo endpoints with auth-scoped ApiClient and headers", async () => {
    const putOctetStreamJson = vi.fn(async () => ({
      blobId: "b1",
      sizeBytes: 64,
      updatedAt: "2026-12-30T00:00:00Z",
    }));
    const getOctetStream = vi.fn(async () => new Uint8Array([1, 2, 3]));
    const del = vi.fn(async () => undefined);

    const api = new ProfilePhotoApi({
      putOctetStreamJson,
      getOctetStream,
      delete: del,
    } as never);

    const bytes = new Uint8Array(64).fill(7);
    await api.upload("blob-1", bytes, "blob-0");
    expect(putOctetStreamJson).toHaveBeenCalledWith(
      "/profile-photos/blob-1",
      bytes,
      expect.any(Number),
      { [PREVIOUS_BLOB_ID_HEADER]: "blob-0" },
      undefined,
    );

    await api.download("blob-1");
    expect(FEDERATION_ATTACHMENT_TOKEN_HEADER).toBe("X-Gdot-Download-Token");
    expect(getOctetStream).toHaveBeenCalledWith("/profile-photos/blob-1", expect.any(Number), undefined);

    await api.downloadFederated("peer.example", "blob-1", "tok-123");
    expect(getOctetStream).toHaveBeenCalledWith(
      "/federation/profile-photos/peer.example/blob-1",
      expect.any(Number),
      undefined,
      { [FEDERATION_ATTACHMENT_TOKEN_HEADER]: "tok-123" },
    );

    await api.deleteOwn();
    expect(del).toHaveBeenCalledWith("/profile-photos");
  });
});
