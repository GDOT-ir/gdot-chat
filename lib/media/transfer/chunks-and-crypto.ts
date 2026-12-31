/**
 * Pure chunk/descriptor helpers and chunk upload/re-encryption adapters
 * (including anonymous sealed-sender attachment upload fallback).
 */
import { base64UrlToBytes, bytesToBase64Url } from "@/lib/crypto/encoding";
import { decryptChunk, encryptChunk, generateMediaKey, generateNoncePrefix, MediaAeadError, plainChunkLength } from "@/lib/crypto/media-aead";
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
import { generateProfileDownloadToken, hashProfileDownloadToken } from "@/lib/crypto/profile-photo-crypto";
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
  if (row.downloadToken) {
    descriptor.downloadToken = row.downloadToken;
    if (row.serverDomain) descriptor.serverDomain = row.serverDomain;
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
  const localDownloadToken = generateProfileDownloadToken();
  const downloadTokenHash = hashProfileDownloadToken(localDownloadToken);
  const sealedApi = ctx.getSealedSenderApi();
  if (sealedApi && ctx.isSealedSenderEnabled()) {
    try {
      const { uploadTokenBase64 } = await sealedApi.issueAttachmentUploadToken(req);
      const created = await sealedApi.createAnonymousAttachment(uploadTokenBase64, req, downloadTokenHash);
      ctx.anonymousUploadTokens.set(created.attachmentId, uploadTokenBase64);
      return { ...created, localDownloadToken };
    } catch (e) {
      throw new AnonymousAttachmentUploadPendingError(
        e instanceof Error ? e.message : "Anonymous attachment upload failed; refusing identified fallback.",
      );
    }
  }
  // sealed-fallback-allow: user-chosen-identified
  const created = await ctx.attachmentsApi.create(req, downloadTokenHash);
  return { ...created, localDownloadToken };
}

export function downloadFieldsFromCreate(
  federationEnabled: boolean,
  created: {
    federationDownloadToken?: string | null;
    serverDomain?: string | null;
    localDownloadToken: string;
  },
): { serverDomain?: string; downloadToken?: string } {
  const fed = federationFieldsFromCreate(federationEnabled, created);
  if (fed.serverDomain && fed.downloadToken) return fed;
  return { downloadToken: created.localDownloadToken };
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
 * SEC-100 / FEAT-53: Decrypt packed source chunks, re-chunk cleanly when the target
 * chunkCount/chunkSize differs, re-encrypt under a fresh (newKey, newNoncePrefix, newAttachmentId),
 * and zero every decrypted plaintext buffer in finally blocks.
 */
export function reencryptChunksWithFreshKey(params: {
  oldChunks: readonly Uint8Array[];
  oldAttachmentId: string;
  oldKey: Uint8Array;
  oldNoncePrefix: Uint8Array;
  oldChunkCount: number;
  oldChunkSize: number;
  plaintextSize: number;
  newAttachmentId: string;
  newKey: Uint8Array;
  newNoncePrefix: Uint8Array;
  newChunkCount: number;
  newChunkSize: number;
}): Uint8Array[] {
  if (!Number.isInteger(params.newChunkCount) || params.newChunkCount < 1) {
    throw new MediaAeadError("Invalid target chunkCount for re-encryption");
  }
  if (!Number.isInteger(params.newChunkSize) || params.newChunkSize < 1) {
    throw new MediaAeadError("Invalid target chunkSize for re-encryption");
  }
  if (params.oldChunks.length !== params.oldChunkCount) {
    throw new MediaAeadError("Source chunk count mismatch");
  }

  // Fast path: identical chunk geometry — stream one chunk at a time without buffering full file.
  if (params.newChunkCount === params.oldChunkCount && params.newChunkSize === params.oldChunkSize) {
    const out: Uint8Array[] = [];
    for (let i = 0; i < params.oldChunkCount; i++) {
      const plain = decryptChunk({
        key: params.oldKey,
        noncePrefix: params.oldNoncePrefix,
        attachmentId: params.oldAttachmentId,
        chunkIndex: i,
        chunkCount: params.oldChunkCount,
        plaintextSize: params.plaintextSize,
        ciphertext: params.oldChunks[i]!,
      });
      try {
        out.push(
          encryptChunk({
            key: params.newKey,
            noncePrefix: params.newNoncePrefix,
            attachmentId: params.newAttachmentId,
            chunkIndex: i,
            chunkCount: params.newChunkCount,
            plaintextSize: params.plaintextSize,
            plaintext: plain,
          }),
        );
      } finally {
        plain.fill(0);
      }
    }
    return out;
  }

  // PERF-50: Streaming rolling-buffer re-chunk path — keeps peak plaintext RAM at
  // O(sourceChunkSize + targetChunkSize) instead of allocating plaintextSize (up to 1 GiB).
  const expectedNewCount = Math.max(1, Math.ceil(params.plaintextSize / params.newChunkSize));
  if (params.newChunkCount !== expectedNewCount) {
    throw new MediaAeadError("Target chunkCount does not match plaintextSize and chunkSize");
  }
  const rolling = new Uint8Array(params.newChunkSize);
  const out: Uint8Array[] = [];
  let rollingLen = 0;
  let totalPlain = 0;
  const emitTargetChunk = (slice: Uint8Array): void => {
    const chunkIndex = out.length;
    if (chunkIndex >= params.newChunkCount) {
      throw new MediaAeadError("Re-chunk produced more chunks than target chunkCount");
    }
    const expectedLen = plainChunkLength(
      params.plaintextSize,
      params.newChunkSize,
      chunkIndex,
      params.newChunkCount,
    );
    if (slice.byteLength !== expectedLen) {
      throw new MediaAeadError("Re-chunk slice length mismatch");
    }
    out.push(
      encryptChunk({
        key: params.newKey,
        noncePrefix: params.newNoncePrefix,
        attachmentId: params.newAttachmentId,
        chunkIndex,
        chunkCount: params.newChunkCount,
        plaintextSize: params.plaintextSize,
        plaintext: slice,
      }),
    );
  };
  try {
    for (let i = 0; i < params.oldChunkCount; i++) {
      const plain = decryptChunk({
        key: params.oldKey,
        noncePrefix: params.oldNoncePrefix,
        attachmentId: params.oldAttachmentId,
        chunkIndex: i,
        chunkCount: params.oldChunkCount,
        plaintextSize: params.plaintextSize,
        ciphertext: params.oldChunks[i]!,
      });
      try {
        if (totalPlain + plain.byteLength > params.plaintextSize) {
          throw new MediaAeadError("Decrypted plaintext exceeds declared plaintextSize");
        }
        totalPlain += plain.byteLength;
        let offset = 0;
        while (offset < plain.byteLength) {
          const remaining = plain.byteLength - offset;
          if (rollingLen === 0 && remaining >= params.newChunkSize) {
            emitTargetChunk(plain.subarray(offset, offset + params.newChunkSize));
            offset += params.newChunkSize;
            continue;
          }
          const copyLen = Math.min(params.newChunkSize - rollingLen, remaining);
          rolling.set(plain.subarray(offset, offset + copyLen), rollingLen);
          rollingLen += copyLen;
          offset += copyLen;
          if (rollingLen === params.newChunkSize) {
            emitTargetChunk(rolling);
            rolling.fill(0);
            rollingLen = 0;
          }
        }
      } finally {
        plain.fill(0);
      }
    }
    if (totalPlain !== params.plaintextSize) {
      throw new MediaAeadError("Decrypted plaintext size mismatch during re-chunk");
    }
    if (rollingLen > 0 || (params.plaintextSize === 0 && out.length === 0)) {
      emitTargetChunk(rolling.subarray(0, rollingLen));
      rollingLen = 0;
    }
    if (out.length !== params.newChunkCount) {
      throw new MediaAeadError("Re-chunk produced fewer chunks than target chunkCount");
    }
    return out;
  } finally {
    rolling.fill(0);
  }
}

/**
 * Full media resend path: decrypt cached ciphertext under the old attachment id,
 * create a new server attachment, re-encrypt with a fresh media key & nonce prefix
 * under the new attachment id, upload, and return an updated descriptor.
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
  const oldKey = base64UrlToBytes(descriptor.key);
  const oldNoncePrefix = base64UrlToBytes(descriptor.noncePrefix);
  const oldChunks = unpackCipherChunks(ciphertext, descriptor.chunkCount);

  const created = await createAttachmentMaybeAnonymous(
    ctx,
    conversation.peerServerDomain || descriptor.serverDomain
      ? { recipientUserId: conversation.peerUserId, sizeBytes: descriptor.size, federated: true }
      : { recipientUserId: conversation.peerUserId, sizeBytes: descriptor.size },
  );

  const newKey = generateMediaKey();
  const newNoncePrefix = generateNoncePrefix();
  try {
    const newChunks = reencryptChunksWithFreshKey({
      oldChunks,
      oldAttachmentId: descriptor.attachmentId,
      oldKey,
      oldNoncePrefix,
      oldChunkCount: descriptor.chunkCount,
      oldChunkSize: descriptor.chunkSize,
      plaintextSize: descriptor.size,
      newAttachmentId: created.attachmentId,
      newKey,
      newNoncePrefix,
      newChunkCount: created.chunkCount,
      newChunkSize: created.chunkSizeBytes,
    });
    for (let i = 0; i < newChunks.length; i++) {
      await putChunkMaybeAnonymous(ctx, created.attachmentId, i, newChunks[i]!);
    }
    await completeMaybeAnonymous(ctx, created.attachmentId);

    const next: MediaPayload = {
      ...descriptor,
      attachmentId: created.attachmentId,
      chunkSize: created.chunkSizeBytes,
      chunkCount: created.chunkCount,
      key: encodeMediaKey(newKey),
      noncePrefix: encodeNoncePrefix(newNoncePrefix),
      clientMessageId: params.clientMessageId,
    };
    // The blob moved to a new attachment id: the old capability token no longer matches it.
    delete next.serverDomain;
    delete next.downloadToken;
    const fresh = downloadFieldsFromCreate(ctx.federation !== null, created);
    if (fresh.serverDomain) next.serverDomain = fresh.serverDomain;
    if (fresh.downloadToken) next.downloadToken = fresh.downloadToken;
    return next;
  } catch (e) {
    const sealedApi = ctx.getSealedSenderApi();
    const token = ctx.anonymousUploadTokens.get(created.attachmentId);
    if (sealedApi && token && typeof sealedApi.deleteAnonymousAttachment === "function") {
      await sealedApi.deleteAnonymousAttachment(token, created.attachmentId).catch(() => undefined);
    }
    ctx.anonymousUploadTokens.delete(created.attachmentId);
    throw e;
  } finally {
    oldKey.fill(0);
    oldNoncePrefix.fill(0);
    newKey.fill(0);
    newNoncePrefix.fill(0);
  }
}
