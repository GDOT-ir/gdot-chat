/**
 * Pure chunk/descriptor helpers and chunk upload/re-encryption adapters
 * (including anonymous sealed-sender attachment upload fallback).
 */
import { base64UrlToBytes, bytesToBase64Url } from "@/lib/crypto/encoding";
import { decryptChunk, encryptChunk, plainChunkLength } from "@/lib/crypto/media-aead";
import type { Conversation, LocalAttachment } from "@/lib/db/types";
import type { RandomAccessFile } from "@/lib/media/chunk-file";
import { packCipherChunks, unpackCipherChunks } from "@/lib/media/media-pack";
import {
  encodeMediaKey,
  encodeNoncePrefix,
  MAX_THUMBNAIL_BYTES,
  MEDIA_ALGORITHM,
  sanitizeFileName,
  type MediaKind,
  type MediaPayload,
} from "@/lib/protocol/payload";
import type { AttachmentStatusDto } from "@/lib/api/attachments-api";
import { federationFieldsFromCreate } from "./federation";
import type { MediaTransferCtx } from "./types";

/** Pure helper: sanitize optional filename, thumbnail, and unchecked-file metadata. */
export function buildOutgoingAttachmentExtras(input: {
  kind: MediaKind;
  fileName?: string;
  thumbnail?: Uint8Array;
  allowUnchecked?: boolean;
}): {
  fileName?: string;
  thumbnail?: Uint8Array;
  metadataUnchecked: boolean;
} {
  return {
    fileName: input.fileName ? sanitizeFileName(input.fileName) || undefined : undefined,
    thumbnail:
      input.thumbnail && input.thumbnail.byteLength > 0 && input.thumbnail.byteLength <= MAX_THUMBNAIL_BYTES
        ? input.thumbnail
        : undefined,
    metadataUnchecked: input.kind === "file" && input.allowUnchecked === true,
  };
}

/** Pure helper: return sorted chunk indices array without mutating input set. */
export function sortChunkIndices(indices: Iterable<number>): number[] {
  return [...indices].sort((a, b) => a - b);
}

/** Pure helper: return chunk indices in [0, chunkCount) not yet present in completed set. */
export function missingChunkIndices(chunkCount: number, completed: ReadonlySet<number>): number[] {
  const missing: number[] = [];
  for (let i = 0; i < chunkCount; i++) {
    if (!completed.has(i)) missing.push(i);
  }
  return missing;
}

/** Pure helper: check whether server attachment status matches encrypted descriptor dimensions. */
export function verifyStatusMatchesDescriptor(
  status: { sizeBytes: number; chunkSizeBytes: number; chunkCount: number },
  expected: { sizeBytes: number; chunkSizeBytes: number; chunkCount: number },
): boolean {
  return (
    status.sizeBytes === expected.sizeBytes &&
    status.chunkSizeBytes === expected.chunkSizeBytes &&
    status.chunkCount === expected.chunkCount
  );
}

/** Pure helper: build the E2EE MediaPayload descriptor for an outgoing attachment. */
export function buildMediaDescriptor(
  row: LocalAttachment,
  clientMessageId: string,
): MediaPayload {
  const descriptor: MediaPayload = {
    v: 1,
    t: "media",
    kind: row.kind,
    attachmentId: row.attachmentId,
    algorithm: MEDIA_ALGORITHM,
    size: row.plainSizeBytes,
    chunkSize: row.chunkSize,
    chunkCount: row.chunkCount,
    mimeType: row.mimeType,
    durationMs: row.durationMs,
    width: row.width,
    height: row.height,
    key: encodeMediaKey(row.mediaKey),
    noncePrefix: encodeNoncePrefix(row.noncePrefix),
    clientMessageId,
  };
  if (row.fileName) descriptor.fileName = row.fileName;
  if (row.thumbnail && row.thumbnail.byteLength > 0) descriptor.thumb = bytesToBase64Url(row.thumbnail);
  // PERF-10 follow-up: tell recipients (remote peers, federated group members) where the blob
  // lives and the capability token. Inside E2EE; recipients on our own server ignore it.
  if (row.serverDomain && row.downloadToken) {
    descriptor.serverDomain = row.serverDomain;
    descriptor.downloadToken = row.downloadToken;
  }
  return descriptor;
}

/** SEC-92: thrown when anonymous attachment upload fails while sealed sender is enabled. */
export class AnonymousAttachmentUploadPendingError extends Error {
  readonly code = "ANONYMOUS_UPLOAD_PENDING";
  constructor(message = "Anonymous attachment upload failed; refusing identified upload fallback.") {
    super(message);
    this.name = "AnonymousAttachmentUploadPendingError";
  }
}

export async function createAttachmentMaybeAnonymous(
  ctx: MediaTransferCtx,
  req:
    | { recipientUserId: string; sizeBytes: number; federated?: boolean }
    | { groupId: string; sizeBytes: number; federated?: boolean },
) {
  const sealedApi = ctx.getSealedSenderApi();
  if (sealedApi && ctx.isSealedSenderEnabled()) {
    try {
      const { uploadTokenBase64 } = await sealedApi.issueAttachmentUploadToken(req);
      const created = await sealedApi.createAnonymousAttachment(uploadTokenBase64, req);
      ctx.anonymousUploadTokens.set(created.attachmentId, uploadTokenBase64);
      return created;
    } catch (e) {
      throw new AnonymousAttachmentUploadPendingError(
        e instanceof Error ? e.message : "Anonymous attachment upload failed; refusing identified fallback.",
      );
    }
  }
  // sealed-fallback-allow: user-chosen-identified
  return ctx.attachmentsApi.create(req);
}

/** FEAT-48: resolve anonymous upload token from memory cache or durable SQLCipher row. */
export async function resolveAnonymousUploadToken(
  ctx: MediaTransferCtx,
  attachmentId: string,
  row?: LocalAttachment | null,
): Promise<string | undefined> {
  const cached = ctx.anonymousUploadTokens.get(attachmentId);
  if (cached) return cached;
  const fromRow = row?.anonymousUploadToken ?? undefined;
  if (fromRow) {
    ctx.anonymousUploadTokens.set(attachmentId, fromRow);
    return fromRow;
  }
  const stored = await ctx.attachmentStore.get(attachmentId);
  const fromDb = stored?.anonymousUploadToken ?? undefined;
  if (fromDb) {
    ctx.anonymousUploadTokens.set(attachmentId, fromDb);
    return fromDb;
  }
  return undefined;
}

/** FEAT-48: wipe anonymous upload token from both memory cache and SQLCipher once finished. */
export async function clearAnonymousUploadToken(
  ctx: MediaTransferCtx,
  attachmentId: string,
): Promise<void> {
  ctx.anonymousUploadTokens.delete(attachmentId);
  await ctx.attachmentStore.updateTransfer(attachmentId, { anonymousUploadToken: null });
}

/** SEC-96: fetch chunk upload status anonymously when sealed sender is enabled. */
export async function getStatusMaybeAnonymous(
  ctx: MediaTransferCtx,
  attachmentId: string,
  row?: LocalAttachment | null,
): Promise<AttachmentStatusDto> {
  const sealedApi = ctx.getSealedSenderApi();
  if (sealedApi && ctx.isSealedSenderEnabled()) {
    const token = await resolveAnonymousUploadToken(ctx, attachmentId, row);
    if (!token) {
      throw new AnonymousAttachmentUploadPendingError("Missing anonymous upload token for attachment status.");
    }
    return sealedApi.getAnonymousAttachmentStatus(token, attachmentId);
  }
  // sealed-fallback-allow: user-chosen-identified
  return ctx.attachmentsApi.getStatus(attachmentId);
}

export async function putChunkMaybeAnonymous(
  ctx: MediaTransferCtx,
  attachmentId: string,
  index: number,
  bytes: Uint8Array,
  signal?: AbortSignal,
): Promise<void> {
  const sealedApi = ctx.getSealedSenderApi();
  if (sealedApi && ctx.isSealedSenderEnabled()) {
    const token = await resolveAnonymousUploadToken(ctx, attachmentId);
    if (!token) {
      throw new AnonymousAttachmentUploadPendingError("Missing anonymous upload token for attachment chunk.");
    }
    await sealedApi.putAnonymousAttachmentChunk(token, attachmentId, index, bytes, signal);
    return;
  }
  // sealed-fallback-allow: user-chosen-identified
  await ctx.attachmentsApi.putChunk(attachmentId, index, bytes, signal);
}

export async function completeMaybeAnonymous(
  ctx: MediaTransferCtx,
  attachmentId: string,
): Promise<void> {
  const sealedApi = ctx.getSealedSenderApi();
  if (sealedApi && ctx.isSealedSenderEnabled()) {
    const token = await resolveAnonymousUploadToken(ctx, attachmentId);
    if (!token) {
      throw new AnonymousAttachmentUploadPendingError("Missing anonymous upload token for attachment complete.");
    }
    await sealedApi.completeAnonymousAttachment(token, attachmentId);
    await clearAnonymousUploadToken(ctx, attachmentId);
    return;
  }
  // sealed-fallback-allow: user-chosen-identified
  await ctx.attachmentsApi.complete(attachmentId);
}

/** Upload missing chunks from packed at-rest ciphertext (no plaintext source). */
export async function uploadRemainingFromDurableCipher(
  ctx: MediaTransferCtx,
  row: LocalAttachment,
): Promise<Uint8Array> {
  if (!ctx.mediaVault || !row.localUri) {
    throw new Error("Durable ciphertext unavailable for resume");
  }
  const packed = await ctx.mediaVault.readDurablePacked(row.localUri);
  const chunks = unpackCipherChunks(packed, row.chunkCount);
  const status = await getStatusMaybeAnonymous(ctx, row.attachmentId, row);
  const uploaded = new Set(status.uploadedChunks);
  for (let i = 0; i < row.chunkCount; i++) {
    const ciphertext = chunks[i]!;
    if (!uploaded.has(i)) {
      await putChunkMaybeAnonymous(ctx, row.attachmentId, i, ciphertext);
      uploaded.add(i);
      await ctx.attachmentStore.updateTransfer(row.attachmentId, {
        uploadedChunks: sortChunkIndices(uploaded),
      });
    }
  }
  await completeMaybeAnonymous(ctx, row.attachmentId);
  return packed;
}

export async function uploadRemainingChunks(
  ctx: MediaTransferCtx,
  row: LocalAttachment,
  source: RandomAccessFile,
): Promise<Uint8Array> {
  const status = await getStatusMaybeAnonymous(ctx, row.attachmentId, row);
  const uploaded = new Set(status.uploadedChunks);
  const cipherChunks: Uint8Array[] = [];
  for (let i = 0; i < row.chunkCount; i++) {
    const len = plainChunkLength(
      row.plainSizeBytes,
      row.chunkSize,
      i,
      row.chunkCount,
    );
    const plaintext = await source.read(i * row.chunkSize, len);
    const ciphertext = encryptChunk({
      key: row.mediaKey,
      noncePrefix: row.noncePrefix,
      attachmentId: row.attachmentId,
      chunkIndex: i,
      chunkCount: row.chunkCount,
      plaintextSize: row.plainSizeBytes,
      plaintext,
    });
    cipherChunks.push(ciphertext);
    if (!uploaded.has(i)) {
      await putChunkMaybeAnonymous(ctx, row.attachmentId, i, ciphertext);
      uploaded.add(i);
      await ctx.attachmentStore.updateTransfer(row.attachmentId, {
        uploadedChunks: sortChunkIndices(uploaded),
      });
    }
  }
  await completeMaybeAnonymous(ctx, row.attachmentId);
  return packCipherChunks(cipherChunks);
}

/**
 * Full media resend path: decrypt cached ciphertext under the old attachment id,
 * create a new server attachment, re-encrypt under the new id, upload, return
 * an updated descriptor (same media key / nonce).
 */
export async function reuploadFromCachedCiphertext(
  ctx: MediaTransferCtx,
  params: {
    conversation: Conversation;
    clientMessageId: string;
    descriptor: MediaPayload;
    ciphertext: Uint8Array;
  },
): Promise<MediaPayload> {
  const { conversation, descriptor, ciphertext } = params;
  const key = base64UrlToBytes(descriptor.key);
  const noncePrefix = base64UrlToBytes(descriptor.noncePrefix);
  const chunks = unpackCipherChunks(ciphertext, descriptor.chunkCount);

  const created = await createAttachmentMaybeAnonymous(
    ctx,
    conversation.peerServerDomain || descriptor.serverDomain
      ? { recipientUserId: conversation.peerUserId, sizeBytes: descriptor.size, federated: true }
      : { recipientUserId: conversation.peerUserId, sizeBytes: descriptor.size },
  );

  for (let i = 0; i < descriptor.chunkCount; i++) {
    const oldCipher = chunks[i]!;
    const plain = decryptChunk({
      key,
      noncePrefix,
      attachmentId: descriptor.attachmentId,
      chunkIndex: i,
      chunkCount: descriptor.chunkCount,
      plaintextSize: descriptor.size,
      ciphertext: oldCipher,
    });
    const newCipher = encryptChunk({
      key,
      noncePrefix,
      attachmentId: created.attachmentId,
      chunkIndex: i,
      chunkCount: created.chunkCount,
      plaintextSize: descriptor.size,
      plaintext: plain,
    });
    await putChunkMaybeAnonymous(ctx, created.attachmentId, i, newCipher);
  }
  await completeMaybeAnonymous(ctx, created.attachmentId);

  const next: MediaPayload = {
    ...descriptor,
    attachmentId: created.attachmentId,
    chunkSize: created.chunkSizeBytes,
    chunkCount: created.chunkCount,
    clientMessageId: params.clientMessageId,
  };
  // The blob moved to a new attachment id: the old capability token no longer matches it.
  delete next.serverDomain;
  delete next.downloadToken;
  const fresh = federationFieldsFromCreate(ctx.federation !== null, created);
  if (fresh.serverDomain && fresh.downloadToken) {
    next.serverDomain = fresh.serverDomain;
    next.downloadToken = fresh.downloadToken;
  }
  return next;
}
