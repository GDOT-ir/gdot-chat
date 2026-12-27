import { describe, expect, it, vi } from "vitest";
import {
  AnonymousAttachmentUploadPendingError,
  completeMaybeAnonymous,
  createAttachmentMaybeAnonymous,
  putChunkMaybeAnonymous,
} from "@/lib/media/transfer/chunks-and-crypto";
import type { MediaTransferCtx } from "@/lib/media/transfer/types";

function makeCtx(sealedEnabled: boolean, sealedApiOverrides: Record<string, unknown> = {}) {
  const attachmentsApi = {
    create: vi.fn(async () => ({ attachmentId: "att-id", chunkSizeBytes: 64, chunkCount: 1 })),
    putChunk: vi.fn(async () => undefined),
    complete: vi.fn(async () => undefined),
  };
  const sealedApi = {
    issueAttachmentUploadToken: vi.fn(async () => ({ uploadTokenBase64: "tok-1" })),
    createAnonymousAttachment: vi.fn(async () => ({ attachmentId: "att-anon", chunkSizeBytes: 64, chunkCount: 1 })),
    putAnonymousAttachmentChunk: vi.fn(async () => undefined),
    completeAnonymousAttachment: vi.fn(async () => undefined),
    ...sealedApiOverrides,
  };
  const attachmentStore = {
    get: vi.fn(async () => null),
    updateTransfer: vi.fn(async () => undefined),
  };
  const ctx = {
    attachmentsApi,
    attachmentStore,
    anonymousUploadTokens: new Map<string, string>(),
    getSealedSenderApi: () => sealedApi,
    isSealedSenderEnabled: () => sealedEnabled,
  } as unknown as MediaTransferCtx;
  return { ctx, attachmentsApi, sealedApi };
}

describe("SEC-92 no identified fallback on anonymous media upload", () => {
  it("throws AnonymousAttachmentUploadPendingError and never calls attachmentsApi.create when anonymous upload fails", async () => {
    const { ctx, attachmentsApi } = makeCtx(true, {
      issueAttachmentUploadToken: vi.fn(async () => {
        throw new Error("503 unavailable");
      }),
    });
    await expect(
      createAttachmentMaybeAnonymous(ctx, { recipientUserId: "u1", sizeBytes: 128 }),
    ).rejects.toThrow(AnonymousAttachmentUploadPendingError);
    expect(attachmentsApi.create).not.toHaveBeenCalled();
  });

  it("refuses identified putChunk/complete when sealed sender is enabled and anonymous token is missing", async () => {
    const { ctx, attachmentsApi } = makeCtx(true);
    await expect(putChunkMaybeAnonymous(ctx, "att-no-tok", 0, new Uint8Array([1]))).rejects.toThrow(
      AnonymousAttachmentUploadPendingError,
    );
    await expect(completeMaybeAnonymous(ctx, "att-no-tok")).rejects.toThrow(
      AnonymousAttachmentUploadPendingError,
    );
    expect(attachmentsApi.putChunk).not.toHaveBeenCalled();
    expect(attachmentsApi.complete).not.toHaveBeenCalled();
  });

  it("uses identified upload endpoints only when sealed sender is explicitly disabled", async () => {
    const { ctx, attachmentsApi } = makeCtx(false);
    const created = await createAttachmentMaybeAnonymous(ctx, { recipientUserId: "u1", sizeBytes: 128 });
    expect(created.attachmentId).toBe("att-id");
    await putChunkMaybeAnonymous(ctx, "att-id", 0, new Uint8Array([1]));
    await completeMaybeAnonymous(ctx, "att-id");
    expect(attachmentsApi.create).toHaveBeenCalledTimes(1);
    expect(attachmentsApi.putChunk).toHaveBeenCalledTimes(1);
    expect(attachmentsApi.complete).toHaveBeenCalledTimes(1);
  });
});
