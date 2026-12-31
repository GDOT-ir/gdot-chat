import { shouldAutoDownloadIncoming } from "@/lib/media/auto-download-policy";
/**
 * Incoming media ingestion, resumable chunk download (local and federated),
 * and startup resume of interrupted outgoing/incoming transfers.
 */
import { base64UrlToBytes } from "@/lib/crypto/encoding";
import { ApiError } from "@/lib/api/api-client";
import { decryptChunk, generateMediaKey, generateNoncePrefix } from "@/lib/crypto/media-aead";
import { packCipherChunks, unpackCipherChunks } from "@/lib/media/media-pack";
import { randomUUID } from "@/lib/crypto/random-id";
import type { Conversation, LocalAttachment, LocalMessage } from "@/lib/db/types";
import type { RandomAccessFile } from "@/lib/media/chunk-file";
import {
  cipherChunkByteLength,
  cipherChunkOffset,
  cipherFileSize,
  isAtRestUri,
  MEDIA_AT_REST_EXT,
} from "@/lib/media/media-at-rest";
import { MetadataStripError, openSanitized } from "@/lib/media/sanitize";
import { mediaPreviewLabel, type MediaPayload } from "@/lib/protocol/payload";
import { useMediaStore } from "@/stores/media-store";
import {
  AnonymousAttachmentUploadPendingError,
  clearAnonymousUploadToken,
  completeMaybeAnonymous,
  createAttachmentMaybeAnonymous,
  downloadFieldsFromCreate,
  putChunkMaybeAnonymous,
  reencryptChunksWithFreshKey,
  sortChunkIndices,
  uploadRemainingChunks,
  uploadRemainingFromDurableCipher,
  verifyStatusMatchesDescriptor,
} from "./chunks-and-crypto";
import { downloadFlightKey, joinFlight, runSingleFlight, uploadFlightKey } from "./single-flight";
import { isNotFoundTransferError, remoteFederationSource } from "./federation";
import { finishOutgoingSignal, persistOutgoingAtRest } from "./outgoing";
import type { MediaTransferCtx } from "./types";

export async function ingestIncomingMedia(
  ctx: MediaTransferCtx,
  params: {
    conversation: Conversation;
    payload: MediaPayload;
    senderDeviceId: string;
    senderUserId?: string;
    serverEnvelopeId: string;
    createdAt: number;
    messageType: 2 | 3 | 4;
    /**
     * Phase 3 round 1: media WE sent from another of our devices (1:1 transcript or group copy).
     * Stored as outgoing, no unread; for a group the caller refreshes the group preview.
     */
    ownCopy?: { isGroup: boolean };
  },
): Promise<void> {
  const existing = await ctx.messageStore.getByServerEnvelopeId(
    params.serverEnvelopeId,
  );
  if (existing) return;

  if (params.payload.clientMessageId) {
    const byClient = await ctx.messageStore.getByClientId(
      params.payload.clientMessageId,
    );
    if (byClient) return;
  }

  const remote = await remoteFederationSource(
    ctx,
    params.payload.serverDomain,
    params.payload.downloadToken,
    params.payload.attachmentId,
  );
  let transferState: LocalAttachment["transferState"] = "pending";
  // A blob on a remote server is not visible on our relay's /v1/attachments; its descriptor
  // sizes are authenticated by the per-chunk AES-GCM at download time instead.
  if (!remote) {
    try {
      // sealed-fallback-allow: recipient-download-metadata-check
      const status = await ctx.attachmentsApi.getStatus(params.payload.attachmentId);
      if (
        !verifyStatusMatchesDescriptor(status, {
          sizeBytes: params.payload.size,
          chunkSizeBytes: params.payload.chunkSize,
          chunkCount: params.payload.chunkCount,
        })
      ) {
        transferState = "failed";
      }
    } catch {
      transferState = "failed";
    }
  }

  const messageId = randomUUID();
  const message: LocalMessage = {
    id: messageId,
    clientId: params.payload.clientMessageId ?? randomUUID(),
    conversationId: params.conversation.id,
    direction: params.ownCopy ? "outgoing" : "incoming",
    kind: params.payload.kind,
    plaintext: "",
    messageType: params.messageType,
    status: transferState === "failed" ? "download_failed" : params.ownCopy ? "sent" : "delivered",
    senderDeviceId: params.senderDeviceId,
    senderUserId: params.senderUserId,
    createdAt: params.createdAt,
    serverEnvelopeId: params.serverEnvelopeId,
    attachmentId: params.payload.attachmentId,
  };
  await ctx.messageStore.insert(message);
  await ctx.attachmentStore.upsert({
    attachmentId: params.payload.attachmentId,
    messageId,
    kind: params.payload.kind,
    mimeType: params.payload.mimeType,
    plainSizeBytes: params.payload.size,
    durationMs: params.payload.durationMs,
    width: params.payload.width,
    height: params.payload.height,
    fileName: params.payload.fileName,
    thumbnail: params.payload.thumb ? base64UrlToBytes(params.payload.thumb) : undefined,
    chunkSize: params.payload.chunkSize,
    chunkCount: params.payload.chunkCount,
    mediaKey: base64UrlToBytes(params.payload.key),
    noncePrefix: base64UrlToBytes(params.payload.noncePrefix),
    transferState,
    uploadedChunks: [],
    downloadedChunks: [],
    createdAt: Date.now(),
    updatedAt: Date.now(),
    ...(remote
      ? { serverDomain: remote.serverDomain, downloadToken: remote.downloadToken }
      : params.payload.downloadToken
        ? { downloadToken: params.payload.downloadToken }
        : {}),
  });
  if (params.ownCopy) {
    if (params.ownCopy.isGroup) return;
    const fresh = (await ctx.conversationStore.getById(params.conversation.id)) ?? params.conversation;
    if (params.createdAt >= fresh.lastMessageAt) {
      await ctx.conversationStore.upsert({
        ...fresh,
        lastMessagePreview: mediaPreviewLabel(params.payload.kind),
        lastMessageAt: params.createdAt,
      });
    }
    return;
  }
  if (params.messageType === 4) {
    // Group media: the preview lives in local_groups (caller: touchGroupPreview). Writing the
    // stand-in conversation (id = group id, peer = sender) collided with the sender's 1:1 chat.
    // Only refresh preview/time of an existing row, keeping its peer fields.
    const existingConv = await ctx.conversationStore.getById(params.conversation.id);
    if (existingConv && params.createdAt >= existingConv.lastMessageAt) {
      await ctx.conversationStore.upsert({
        ...existingConv,
        lastMessagePreview: mediaPreviewLabel(params.payload.kind),
        lastMessageAt: params.createdAt,
      });
    }
    return;
  }
  await ctx.conversationStore.upsert({
    ...params.conversation,
    lastMessagePreview: mediaPreviewLabel(params.payload.kind),
    lastMessageAt: params.createdAt,
    unreadCount: params.conversation.unreadCount + 1,
  });
}

export async function downloadAttachment(
  ctx: MediaTransferCtx,
  attachmentId: string,
): Promise<void> {
  // Single-flight: auto-download, resumeInterrupted, history fetch and a manual tap share one download.
  return runSingleFlight(ctx, downloadFlightKey(attachmentId), () =>
    downloadAttachmentOnce(ctx, attachmentId),
  );
}

async function downloadAttachmentOnce(
  ctx: MediaTransferCtx,
  attachmentId: string,
): Promise<void> {
  const row = await ctx.attachmentStore.get(attachmentId);
  if (!row) throw new Error("Attachment not found");
  if (row.transferState === "available" && row.localUri && row.atRestEncrypted) {
    return;
  }

  const remote = await remoteFederationSource(
    ctx,
    row.serverDomain,
    row.downloadToken,
    attachmentId,
  );
  if (!remote) {
    // sealed-fallback-allow: recipient-download-metadata-check
    const status = await ctx.attachmentsApi.getStatus(attachmentId);
    if (
      !verifyStatusMatchesDescriptor(status, {
        sizeBytes: row.plainSizeBytes,
        chunkSizeBytes: row.chunkSize,
        chunkCount: row.chunkCount,
      })
    ) {
      throw new Error(
        "Attachment metadata does not match the encrypted descriptor",
      );
    }
  }

  await ctx.messageStore.updateStatus(row.messageId, "downloading");
  await ctx.attachmentStore.updateTransfer(attachmentId, {
    transferState: "downloading",
  });

  const downloaded = new Set(row.downloadedChunks);
  const cipherSize = cipherFileSize(
    row.plainSizeBytes,
    row.chunkSize,
    row.chunkCount,
  );
  // Durable file stores wire ciphertext (not plaintext) under Documents/gdot-media.
  const dest =
    row.localUri && row.atRestEncrypted
      ? { file: await ctx.files.openExistingFile(row.localUri), uri: row.localUri }
      : await ctx.files.createOutputFile(
          attachmentId,
          MEDIA_AT_REST_EXT,
          cipherSize,
        );

  try {
    for (let i = 0; i < row.chunkCount; i++) {
      if (downloaded.has(i)) continue;
      // Federated: one ?chunk=i request through our home server's S2S proxy, retried per chunk.
      const ciphertext = remote
        ? (
            await ctx.federation!.client.downloadFederatedAttachment({
              serverDomain: remote.serverDomain,
              attachmentId,
              downloadToken: remote.downloadToken,
              chunk: i,
            })
          ).bytes
        : await (() => {
            if (!row.downloadToken) {
              throw new Error("Missing anonymous attachment download token");
            }
            return ctx.attachmentsApi.getAnonymousChunk(attachmentId, i, row.downloadToken);
          })();
      // Authenticate chunk before writing durable ciphertext.
      decryptChunk({
        key: row.mediaKey,
        noncePrefix: row.noncePrefix,
        attachmentId,
        chunkIndex: i,
        chunkCount: row.chunkCount,
        plaintextSize: row.plainSizeBytes,
        ciphertext,
      });
      const off = cipherChunkOffset(
        row.plainSizeBytes,
        row.chunkSize,
        row.chunkCount,
        i,
      );
      const expectLen = cipherChunkByteLength(
        row.plainSizeBytes,
        row.chunkSize,
        row.chunkCount,
        i,
      );
      if (ciphertext.byteLength !== expectLen) {
        throw new Error("Unexpected ciphertext chunk length");
      }
      await dest.file.write(off, ciphertext);
      downloaded.add(i);
      await ctx.attachmentStore.updateTransfer(attachmentId, {
        downloadedChunks: sortChunkIndices(downloaded),
        localUri: dest.uri,
      });
    }
    await dest.file.close();
    // Anonymous downloads rely on server TTL expiry; no signed-in download-complete ack.
    const current = await ctx.attachmentStore.get(attachmentId);
    if (current) {
      await ctx.attachmentStore.upsert({
        ...current,
        transferState: "available",
        localUri: dest.uri,
        atRestEncrypted: true,
        downloadedChunks: sortChunkIndices(downloaded),
        updatedAt: Date.now(),
      });
    }
    await ctx.messageStore.updateStatus(row.messageId, "available");
  } catch (e) {
    await ctx.attachmentStore.updateTransfer(attachmentId, {
      transferState: "failed",
    });
    await ctx.messageStore.updateStatus(row.messageId, "download_failed");
    if (isNotFoundTransferError(e, remote !== null)) {
      throw new Error("This media is no longer available on the server.");
    }
    throw e instanceof Error ? e : new Error("Download failed");
  }
}

export async function resumeInterrupted(ctx: MediaTransferCtx): Promise<void> {
  const rows = await ctx.attachmentStore.listIncomplete();
  for (const row of rows) {
    try {
      if (row.transferState === "uploading") {
        await resumeOutgoing(ctx, row);
        continue;
      }
      if (row.transferState === "pending") {
        const pendingMsg = await ctx.messageStore.getById(row.messageId);
        if (pendingMsg?.direction === "outgoing") {
          await resumeOutgoing(ctx, row);
          continue;
        }
      }
      const m = await ctx.messageStore.getById(row.messageId);
      const fromOwnDevice = m?.direction === "outgoing";
      let accepted = true;
      if (!fromOwnDevice && row.groupId) {
        accepted = ctx.isGroupInvitePending
          ? !(await ctx.isGroupInvitePending(row.groupId).catch(() => true))
          : false;
      }
      const allowed = await shouldAutoDownloadIncoming({
        policy: useMediaStore.getState().autoDownloadPolicy,
        fromOwnDevice,
        accepted,
      });
      if (!allowed) continue;
      await downloadAttachment(ctx, row.attachmentId);
    } catch {
      /* resume best-effort */
    }
  }
}

export async function resumeOutgoing(ctx: MediaTransferCtx, row: LocalAttachment): Promise<void> {
  const key = uploadFlightKey(row.messageId);
  const running = joinFlight(ctx, key);
  if (running) {
    // The original send (or another resume) of this message is still uploading: wait for it
    // instead of uploading the same chunks again. If it failed, resume below.
    try {
      await running;
      return;
    } catch {
      /* the running upload failed; fall through and resume */
    }
  }
  return runSingleFlight(ctx, key, () => resumeOutgoingOnce(ctx, row));
}

async function resumeOutgoingOnce(ctx: MediaTransferCtx, row: LocalAttachment): Promise<void> {  const message = await ctx.messageStore.getById(row.messageId);
  const conversationId = message?.conversationId ?? "";
  let conversation = await ctx.conversationStore.getById(conversationId);
  const groupId = row.groupId;
  if (!conversation && groupId) {
    const localId = await ctx.identityStore.getLocalIdentity();
    conversation = {
      id: groupId,
      peerUserId: localId?.userId ?? "group",
      peerUsername: `group:${groupId.slice(0, 8)}`,
      peerDeviceId: localId?.deviceId ?? "group",
      lastMessagePreview: "",
      lastMessageAt: 0,
      unreadCount: 0,
    };
  }
  if (!conversation) return;

  // Prefer durable .genc (no plaintext on disk) when at-rest already persisted.
  let encryptedBlob: Uint8Array | null = null;
  let working = row;
  if (
    row.atRestEncrypted &&
    row.localUri &&
    isAtRestUri(row.localUri) &&
    ctx.mediaVault
  ) {
    try {
      encryptedBlob = await uploadRemainingFromDurableCipher(ctx, row);
    } catch (e) {
      const sealedOn = Boolean(ctx.getSealedSenderApi() && ctx.isSealedSenderEnabled());
      const expiredToken =
        sealedOn && e instanceof ApiError && (e.status === 401 || e.status === 403 || e.status === 404);
      if (expiredToken || (sealedOn && e instanceof AnonymousAttachmentUploadPendingError)) {
        try {
          const reminted = await remintAnonymousUploadFromDurable(ctx, working, conversation, groupId);
          working = reminted.row;
          encryptedBlob = reminted.encryptedBlob;
        } catch (remintErr) {
          const waitStatus = groupId ? "waiting_for_group_key" : "waiting_for_peer_key";
          await ctx.messageStore.updateStatus(working.messageId, waitStatus);
          await ctx.attachmentStore.updateTransfer(working.attachmentId, {
            transferState: "pending",
            anonymousUploadToken: null,
          });
          ctx.anonymousUploadTokens.delete(working.attachmentId);
          ctx.onAnonymousUploadPending?.(working.messageId, groupId);
          throw remintErr instanceof AnonymousAttachmentUploadPendingError
            ? remintErr
            : new AnonymousAttachmentUploadPendingError(
                remintErr instanceof Error ? remintErr.message : "Failed to re-mint anonymous upload token.",
              );
        }
      } else if (e instanceof AnonymousAttachmentUploadPendingError) {
        const waitStatus = groupId ? "waiting_for_group_key" : "waiting_for_peer_key";
        await ctx.messageStore.updateStatus(row.messageId, waitStatus);
        await ctx.attachmentStore.updateTransfer(row.attachmentId, { transferState: "pending" });
        ctx.onAnonymousUploadPending?.(row.messageId, groupId);
        throw e;
      } else {
        throw e;
      }
    }
  } else if (row.sourceUri) {
    const sourceUri = row.sourceUri;
    let source: RandomAccessFile;
    try {
      source = await openSanitized(() => ctx.files.openExistingFile(sourceUri), row.mimeType, ctx.sanitizer, {
        kind: row.kind,
        allowUnchecked: row.kind === "file" && row.metadataUnchecked === true,
      });
      if (source.size !== row.plainSizeBytes) {
        await source.close();
        throw new MetadataStripError("source changed since the upload started");
      }
    } catch (e) {
      if (e instanceof MetadataStripError) {
        // Fail closed: never upload unstripped bytes; the message shows as failed.
        await ctx.messageStore.updateStatus(row.messageId, "failed");
        await ctx.attachmentStore.updateTransfer(row.attachmentId, { transferState: "failed" });
        await ctx.mediaVault?.scrubPlaintextSource(sourceUri, "");
      }
      throw e;
    }
    try {
      if (working.attachmentId.startsWith("local-")) {
        const created = await createAttachmentMaybeAnonymous(
          ctx,
          groupId
            ? { groupId, sizeBytes: source.size }
            : conversation.peerServerDomain
              ? { recipientUserId: conversation.peerUserId, sizeBytes: source.size, federated: true }
              : { recipientUserId: conversation.peerUserId, sizeBytes: source.size },
        );
        const fedFields = downloadFieldsFromCreate(ctx.federation !== null, created);
        const nextRow: LocalAttachment = {
          ...working,
          attachmentId: created.attachmentId,
          chunkSize: created.chunkSizeBytes,
          chunkCount: created.chunkCount,
          transferState: "uploading",
          uploadedChunks: [],
          updatedAt: ctx.clock(),
          ...fedFields,
          anonymousUploadToken: ctx.anonymousUploadTokens.get(created.attachmentId) ?? null,
        };
        await ctx.attachmentStore.upsert(nextRow);
        await ctx.messageStore.updateAttachmentId(working.messageId, created.attachmentId);
        await ctx.attachmentStore.delete(working.attachmentId);
        working = nextRow;
      }
      try {
        encryptedBlob = await uploadRemainingChunks(ctx, working, source);
      } catch (uploadErr) {
        const sealedOn = Boolean(ctx.getSealedSenderApi() && ctx.isSealedSenderEnabled());
        const expiredToken =
          sealedOn &&
          uploadErr instanceof ApiError &&
          (uploadErr.status === 401 || uploadErr.status === 403 || uploadErr.status === 404);
        if (!expiredToken) throw uploadErr;
        await clearAnonymousUploadToken(ctx, working.attachmentId);
        const created = await createAttachmentMaybeAnonymous(
          ctx,
          groupId
            ? { groupId, sizeBytes: source.size }
            : conversation.peerServerDomain || working.serverDomain
              ? { recipientUserId: conversation.peerUserId, sizeBytes: source.size, federated: true }
              : { recipientUserId: conversation.peerUserId, sizeBytes: source.size },
        );
        const fedFields = downloadFieldsFromCreate(ctx.federation !== null, created);
        const nextRow: LocalAttachment = {
          ...working,
          attachmentId: created.attachmentId,
          chunkSize: created.chunkSizeBytes,
          chunkCount: created.chunkCount,
          transferState: "uploading",
          uploadedChunks: [],
          updatedAt: ctx.clock(),
          ...fedFields,
          anonymousUploadToken: ctx.anonymousUploadTokens.get(created.attachmentId) ?? null,
        };
        await ctx.attachmentStore.upsert(nextRow);
        await ctx.messageStore.updateAttachmentId(working.messageId, created.attachmentId);
        await ctx.attachmentStore.delete(working.attachmentId);
        working = nextRow;
        encryptedBlob = await uploadRemainingChunks(ctx, working, source);
      }
      working = await persistOutgoingAtRest(ctx, working, encryptedBlob);
    } catch (e) {
      if (e instanceof AnonymousAttachmentUploadPendingError) {
        const waitStatus = groupId ? "waiting_for_group_key" : "waiting_for_peer_key";
        await ctx.messageStore.updateStatus(working.messageId, waitStatus);
        await ctx.attachmentStore.updateTransfer(working.attachmentId, {
          transferState: "pending",
        });
        ctx.onAnonymousUploadPending?.(working.messageId, groupId);
        throw e;
      }
      throw e;
    } finally {
      await source.close();
    }
  } else {
    return;
  }

  if (message && !message.serverEnvelopeId) {
    await finishOutgoingSignal(
      ctx,
      conversation,
      working,
      row.messageId,
      message.clientId,
      message.createdAt,
      encryptedBlob,
      groupId,
    );
  } else if (encryptedBlob.byteLength > 0 && ctx.mediaBlobCache && message) {
    await ctx.mediaBlobCache.put(
      message.clientId,
      encryptedBlob,
      ctx.clock(),
    );
  }
}

/**
 * FEAT-48: When a persisted anonymous upload token or server attachment has expired
 * across an app restart, re-mint a fresh anonymous attachment strictly from durable
 * ciphertext (re-encrypting chunks under the new attachmentId). Never falls back to
 * identified upload endpoints.
 */
async function remintAnonymousUploadFromDurable(
  ctx: MediaTransferCtx,
  row: LocalAttachment,
  conversation: Conversation,
  groupId: string | undefined,
): Promise<{ row: LocalAttachment; encryptedBlob: Uint8Array }> {
  if (!ctx.mediaVault || !row.localUri) {
    throw new AnonymousAttachmentUploadPendingError("Durable ciphertext unavailable for anonymous re-mint.");
  }
  const oldPacked = await ctx.mediaVault.readDurablePacked(row.localUri);
  const oldChunks = unpackCipherChunks(oldPacked, row.chunkCount);
  const created = await createAttachmentMaybeAnonymous(
    ctx,
    groupId
      ? { groupId, sizeBytes: row.plainSizeBytes }
      : conversation.peerServerDomain || row.serverDomain
        ? { recipientUserId: conversation.peerUserId, sizeBytes: row.plainSizeBytes, federated: true }
        : { recipientUserId: conversation.peerUserId, sizeBytes: row.plainSizeBytes },
  );

  const newKey = generateMediaKey();
  const newNoncePrefix = generateNoncePrefix();
  const createdToken = ctx.anonymousUploadTokens.get(created.attachmentId) ?? null;
  let newRowUpserted = false;
  let oldRowSwapped = false;
  let savedLocalUri: string | undefined;
  try {
    const newChunks = reencryptChunksWithFreshKey({
      oldChunks,
      oldAttachmentId: row.attachmentId,
      oldKey: row.mediaKey,
      oldNoncePrefix: row.noncePrefix,
      oldChunkCount: row.chunkCount,
      oldChunkSize: row.chunkSize,
      plaintextSize: row.plainSizeBytes,
      newAttachmentId: created.attachmentId,
      newKey,
      newNoncePrefix,
      newChunkCount: created.chunkCount,
      newChunkSize: created.chunkSizeBytes,
    });
    const uploaded: number[] = [];
    for (let i = 0; i < newChunks.length; i++) {
      await putChunkMaybeAnonymous(ctx, created.attachmentId, i, newChunks[i]!);
      uploaded.push(i);
    }
    await completeMaybeAnonymous(ctx, created.attachmentId);

    // FEAT-53: Keep old local_attachments row intact until the new upload fully completes.
    const fedFields = downloadFieldsFromCreate(ctx.federation !== null, created);
    const newPacked = packCipherChunks(newChunks);
    const baseNewRow: LocalAttachment = {
      ...row,
      attachmentId: created.attachmentId,
      chunkSize: created.chunkSizeBytes,
      chunkCount: created.chunkCount,
      mediaKey: newKey,
      noncePrefix: newNoncePrefix,
      localUri: undefined,
      sourceUri: undefined,
      atRestEncrypted: false,
      transferState: "ready",
      uploadedChunks: uploaded,
      updatedAt: ctx.clock(),
      // FEAT-54: Clear stale federation metadata before applying new upload's fields.
      serverDomain: undefined,
      downloadToken: undefined,
      ...fedFields,
      anonymousUploadToken: null,
    };
    const savedRow = await persistOutgoingAtRest(ctx, baseNewRow, newPacked);
    savedLocalUri = savedRow.localUri;
    newRowUpserted = true;
    await ctx.messageStore.updateAttachmentId(row.messageId, created.attachmentId);
    oldRowSwapped = true;
    await ctx.attachmentStore.delete(row.attachmentId).catch(() => undefined);
    await clearAnonymousUploadToken(ctx, row.attachmentId).catch(() => undefined);
    ctx.anonymousUploadTokens.delete(row.attachmentId);
    if (row.localUri && row.localUri !== savedRow.localUri) {
      await ctx.mediaVault.deleteAttachmentFiles?.({
        attachmentId: row.attachmentId,
        localUri: row.localUri,
        sourceUri: row.sourceUri,
      }).catch(() => undefined);
    }
    return { row: savedRow, encryptedBlob: newPacked };
  } catch (err) {
    if (!oldRowSwapped) {
      if (newRowUpserted) {
        await ctx.attachmentStore.delete(created.attachmentId).catch(() => undefined);
      }
      // FEAT-56: Remove the newly written .genc file if swapping the message pointer failed.
      if (savedLocalUri || newRowUpserted) {
        await ctx.mediaVault.deleteAttachmentFiles?.({
          attachmentId: created.attachmentId,
          localUri: savedLocalUri,
        }).catch(() => undefined);
      }
      const sealedApi = ctx.getSealedSenderApi();
      if (sealedApi && createdToken && typeof sealedApi.deleteAnonymousAttachment === "function") {
        await sealedApi.deleteAnonymousAttachment(createdToken, created.attachmentId).catch(() => undefined);
      }
      ctx.anonymousUploadTokens.delete(created.attachmentId);
    }
    throw err;
  }
}
