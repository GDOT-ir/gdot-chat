import { describe, expect, it } from "vitest";
import { ApiError } from "@/lib/api/api-client";
import type { LocalAttachment } from "@/lib/db/types";
import {
  buildMediaDescriptor,
  buildOutgoingAttachmentExtras,
  missingChunkIndices,
  sortChunkIndices,
  verifyStatusMatchesDescriptor,
} from "./chunks-and-crypto";
import {
  federationFieldsFromCreate,
  isNotFoundTransferError,
  isRemoteProbeStatus,
  normalizeFederationPair,
} from "./federation";

function makeAttachment(overrides: Partial<LocalAttachment> = {}): LocalAttachment {
  return {
    attachmentId: "att-123",
    messageId: "msg-1",
    kind: "image",
    mimeType: "image/jpeg",
    plainSizeBytes: 2048,
    chunkSize: 1024,
    chunkCount: 2,
    mediaKey: new Uint8Array(32).fill(7),
    noncePrefix: new Uint8Array(12).fill(3),
    transferState: "uploading",
    uploadedChunks: [],
    downloadedChunks: [],
    createdAt: 1000,
    updatedAt: 1000,
    ...overrides,
  };
}

describe("media transfer pure helpers", () => {
  it("normalizes federation pairs and create fields", () => {
    expect(normalizeFederationPair("  Example.ORG  ", "  tok-abc  ")).toEqual({
      serverDomain: "example.org",
      downloadToken: "tok-abc",
    });
    expect(normalizeFederationPair("", "tok")).toBeNull();
    expect(normalizeFederationPair("example.org", "   ")).toBeNull();
    expect(federationFieldsFromCreate(false, { serverDomain: "a.org", federationDownloadToken: "tok" })).toEqual({});
    expect(federationFieldsFromCreate(true, { serverDomain: "A.ORG", federationDownloadToken: " tok " })).toEqual({
      serverDomain: "a.org",
      downloadToken: "tok",
    });
  });

  it("classifies 404 and remote probe statuses accurately", () => {
    expect(isNotFoundTransferError(new ApiError("missing", 404), false)).toBe(true);
    expect(isNotFoundTransferError(new ApiError("boom", 500), false)).toBe(false);
    expect(isRemoteProbeStatus(new ApiError("nf", 404))).toBe(true);
    expect(isRemoteProbeStatus(new ApiError("gone", 410))).toBe(true);
    expect(isRemoteProbeStatus(new ApiError("forbidden", 403))).toBe(true);
    expect(isRemoteProbeStatus(new ApiError("down", 503))).toBe(false);
    expect(isRemoteProbeStatus(new Error("network"))).toBe(false);
  });

  it("sanitizes outgoing attachment extras and checks unchecked flag only for files", () => {
    const thumb = new Uint8Array([1, 2, 3]);
    expect(
      buildOutgoingAttachmentExtras({
        kind: "file",
        fileName: "../secret/report.pdf",
        thumbnail: thumb,
        allowUnchecked: true,
      }),
    ).toEqual({
      fileName: "report.pdf",
      thumbnail: thumb,
      metadataUnchecked: true,
    });
    expect(
      buildOutgoingAttachmentExtras({
        kind: "image",
        thumbnail: new Uint8Array(0),
        allowUnchecked: true,
      }).metadataUnchecked,
    ).toBe(false);
    expect(
      buildOutgoingAttachmentExtras({
        kind: "image",
        thumbnail: new Uint8Array(0),
      }).thumbnail,
    ).toBeUndefined();
  });

  it("sorts chunk indices, finds missing indices, and checks status dimensions", () => {
    const done = new Set([3, 0, 1]);
    expect(sortChunkIndices(done)).toEqual([0, 1, 3]);
    expect(missingChunkIndices(5, done)).toEqual([2, 4]);
    expect(
      verifyStatusMatchesDescriptor(
        { sizeBytes: 2048, chunkSizeBytes: 1024, chunkCount: 2 },
        { sizeBytes: 2048, chunkSizeBytes: 1024, chunkCount: 2 },
      ),
    ).toBe(true);
    expect(
      verifyStatusMatchesDescriptor(
        { sizeBytes: 2049, chunkSizeBytes: 1024, chunkCount: 2 },
        { sizeBytes: 2048, chunkSizeBytes: 1024, chunkCount: 2 },
      ),
    ).toBe(false);
  });

  it("builds encrypted media descriptor with optional federation fields", () => {
    const desc = buildMediaDescriptor(
      makeAttachment({
        fileName: "pic.jpg",
        thumbnail: new Uint8Array([9, 8, 7]),
        serverDomain: "remote.example",
        downloadToken: "cap-token",
      }),
      "client-42",
    );
    expect(desc.attachmentId).toBe("att-123");
    expect(desc.clientMessageId).toBe("client-42");
    expect(desc.fileName).toBe("pic.jpg");
    expect(desc.thumb).toBeTruthy();
    expect(desc.serverDomain).toBe("remote.example");
    expect(desc.downloadToken).toBe("cap-token");
  });
});
