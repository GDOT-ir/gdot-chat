/**
 * Outgoing media send pipeline: sanitize (fail closed), create attachment,
 * upload encrypted chunks, persist durable at-rest ciphertext & scrub plaintext,
 * then post the encrypted Signal / Sender Key descriptor.
 */
import { generateMediaKey, generateNoncePrefix } from "@/lib/crypto/media-aead";
import { randomUUID } from "@/lib/crypto/random-id";
import type { Conversation, LocalAttachment, LocalMessage } from "@/lib/db/types";
import type { RandomAccessFile } from "@/lib/media/chunk-file";
import { isAtRestUri } from "@/lib/media/media-at-rest";
import { MetadataStripError, openSanitized } from "@/lib/media/sanitize";
import {
  mediaPreviewLabel,
  serializeMediaPayload,
  withExpiry,
} from "@/lib/protocol/payload";
import { OUTBOX_TTL_MS } from "@/lib/session/outbox-constants";
import {
  buildMediaDescriptor,
  buildOutgoingAttachmentExtras,
  AnonymousAttachmentUploadPendingError,
  clearAnonymousUploadToken,
  createAttachmentMaybeAnonymous,
  resolveAnonymousUploadToken,
  uploadRemainingChunks,
} from "./chunks-and-crypto";
import { federationFieldsFromCreate } from "./federation";
import { runSingleFlight, uploadFlightKey } from "./single-flight";
import type { MediaTransferCtx, SendMediaInput } from "./types";

/**
 * Persist packed wire ciphertext under gdot-media, scrub plaintext sourceUri,
 * and mark the attachment at-rest. Safe to call more than once.
 */
export async function persistOutgoingAtRest(
  ctx: MediaTransferCtx,
  row: LocalAttachment,
  encryptedBlob: Uint8Array,
): Promise<LocalAttachment> {
  if (encryptedBlob.byteLength === 0 || !ctx.mediaVault) {
    return row;
  }
  if (row.atRestEncrypted && row.localUri && isAtRestUri(row.localUri)) {
    await ctx.mediaVault.scrubPlaintextSource(row.sourceUri, row.localUri);
    if (row.sourceUri) {
      const fresh = await ctx.attachmentStore.get(row.attachmentId);
      const cleared = {
        ...row,
        anonymousUploadToken: fresh ? (fresh.anonymousUploadToken ?? null) : (row.anonymousUploadToken ?? null),
        sourceUri: undefined,
        updatedAt: Date.now(),
      };
      await ctx.attachmentStore.upsert(cleared);
      return cleared;
    }
    return row;
  }

  const durableUri = await ctx.mediaVault.persistPackedCipher(
    row.attachmentId,
    encryptedBlob,
  );
  let next: LocalAttachment;
  try {
    await ctx.mediaVault.scrubPlaintextSource(row.sourceUri, durableUri);
    const fresh = await ctx.attachmentStore.get(row.attachmentId);
    next = {
      ...row,
      anonymousUploadToken: fresh ? (fresh.anonymousUploadToken ?? null) : (row.anonymousUploadToken ?? null),
      localUri: durableUri,
      sourceUri: undefined,
      atRestEncrypted: true,
      updatedAt: Date.now(),
    };
    await ctx.attachmentStore.upsert(next);
  } catch (err) {
    // FEAT-57: the .genc was written before SQLite recorded it. If SQLite fails here the caller
    // never learns the path (normal send and remintAnonymousUploadFromDurable alike), so remove
    // the newly written file before rethrowing instead of leaving an orphan on disk.
    await ctx.mediaVault
      .deleteAttachmentFiles?.({ attachmentId: row.attachmentId, localUri: durableUri })
      .catch(() => undefined);
    throw err;
  }
  await ctx
    .getDisappearing()
    ?.registerExpiringFile?.(durableUri, { messageId: row.messageId, attachmentId: row.attachmentId })
    .catch(() => undefined);
  return next;
}

export async function finishOutgoingSignal(
  ctx: MediaTransferCtx,
  conversation: Conversation,
  row: LocalAttachment,
  messageId: string,
  clientMessageId: string,
  createdAt: number,
  encryptedBlob: Uint8Array,
  groupId?: string,
): Promise<void> {
  const descriptor = buildMediaDescriptor(row, clientMessageId);
  await ctx.messageStore.updateStatus(messageId, "sending");
  const plaintext = withExpiry(
    serializeMediaPayload(descriptor),
    (await ctx.getDisappearing()?.ttlOfMessage(messageId)) ?? 0,
  );
  // Persist .genc + scrub plaintext source before Signal post so a failed
  // send / crash never leaves queued outgoing media as plaintext on disk.
  const atRestRow = await persistOutgoingAtRest(ctx, row, encryptedBlob);
  let envelopeId: string;
  if (groupId) {
    const sendGroupPlaintext = ctx.getSendGroupPlaintext();
    if (!sendGroupPlaintext) {
      throw new Error("Group media sender is not configured");
    }
    const result = await sendGroupPlaintext(groupId, plaintext);
    envelopeId = result.envelopeIds[0] ?? clientMessageId;
  } else {
    const sent = await ctx.sendSignal(conversation, plaintext);
    envelopeId = sent.envelopeId;
  }

  await ctx.messageStore.updateServerEnvelopeId(messageId, envelopeId);
  await ctx.messageStore.updateStatus(messageId, "sent");

  const durableUri = atRestRow.localUri ?? atRestRow.sourceUri;
  const current = await ctx.attachmentStore.get(row.attachmentId);
  if (current) {
    await ctx.attachmentStore.upsert({
      ...current,
      ...atRestRow,
      anonymousUploadToken: current.anonymousUploadToken ?? null,
      transferState: "available",
      localUri: durableUri,
      groupId: groupId ?? current.groupId ?? atRestRow.groupId,
      atRestEncrypted: atRestRow.atRestEncrypted ?? current.atRestEncrypted,
      sourceUri: undefined,
      updatedAt: Date.now(),
    });
  } else {
    await ctx.attachmentStore.updateTransfer(row.attachmentId, {
      transferState: "available",
      localUri: durableUri,
    });
  }
  if (!groupId) {
    await ctx.conversationStore.upsert({
      ...conversation,
      lastMessagePreview: mediaPreviewLabel(row.kind),
      lastMessageAt: createdAt,
    });
  }

  let blobCached = false;
  if (ctx.mediaBlobCache && encryptedBlob.byteLength > 0) {
    const result = await ctx.mediaBlobCache.put(
      clientMessageId,
      encryptedBlob,
      ctx.clock(),
    );
    blobCached = result === "stored";
  }
  if (ctx.outboxStore) {
    await ctx.outboxStore.upsertPending({
      clientMessageId,
      localMessageId: messageId,
      conversationId: groupId ?? conversation.id,
      peerUserId: groupId ? "group" : conversation.peerUserId,
      peerDeviceId: groupId ? "group" : conversation.peerDeviceId,
      plaintext,
      payloadKind: "media",
      mediaAttachmentId: row.attachmentId,
      mediaBlobCached: blobCached,
      groupId,
      createdAt,
      expiresAt: createdAt + OUTBOX_TTL_MS,
    });
  }
}

export async function sendOutgoingMedia(
  ctx: MediaTransferCtx,
  input: SendMediaInput,
): Promise<void> {
  let conversation = await ctx.conversationStore.getById(input.conversationId);
  if (!conversation && input.groupId) {
    const localId = await ctx.identityStore.getLocalIdentity();
    conversation = {
      id: input.groupId,
      peerUserId: localId?.userId ?? "group",
      peerUsername: "group",
      peerDeviceId: localId?.deviceId ?? "local-device",
      lastMessagePreview: "",
      lastMessageAt: 0,
      unreadCount: 0,
    };
  }
  if (!conversation) throw new Error("Conversation not found");
  const local = await ctx.identityStore.getLocalIdentity();
  // Round 7 (D9 fail closed): strip location/device metadata and audit before anything is
  // stored, uploaded or encrypted. On refusal nothing is sent and the recording is deleted.
  let source: RandomAccessFile;
  try {
    source = await openSanitized(() => ctx.files.openExistingFile(input.uri), input.mimeType, ctx.sanitizer, {
      kind: input.kind,
      allowUnchecked: input.kind === "file" && input.allowUnchecked === true,
    });
  } catch (e) {
    if (e instanceof MetadataStripError) await ctx.mediaVault?.scrubPlaintextSource(input.uri, "");
    throw e;
  }
  const size = source.size;
  if (size <= 0) throw new Error("Recording is empty");
  const extra = buildOutgoingAttachmentExtras(input);

  const key = generateMediaKey();
  const noncePrefix = generateNoncePrefix();
  const messageId = randomUUID();
  const clientId = randomUUID();
  const createdAt = ctx.clock();
  const tempId = `local-${randomUUID()}`;
  // Single-flight: while this send uploads, resumeInterrupted / the anonymous-upload flush join it
  // instead of uploading the same chunks a second time.
  await runSingleFlight(ctx, uploadFlightKey(messageId), () =>
    sendOutgoingMediaHeld(ctx, input, { conversation, local, source, size, extra, key, noncePrefix, messageId, clientId, createdAt, tempId }),
  );
}

async function sendOutgoingMediaHeld(
  ctx: MediaTransferCtx,
  input: SendMediaInput,
  held: {
    conversation: Conversation;
    local: Awaited<ReturnType<MediaTransferCtx["identityStore"]["getLocalIdentity"]>>;
    source: RandomAccessFile;
    size: number;
    extra: ReturnType<typeof buildOutgoingAttachmentExtras>;
    key: Uint8Array;
    noncePrefix: Uint8Array;
    messageId: string;
    clientId: string;
    createdAt: number;
    tempId: string;
  },
): Promise<void> {
  const { conversation, local, source, size, extra, key, noncePrefix, messageId, clientId, createdAt, tempId } = held;

  const message: LocalMessage = {
    id: messageId,
    clientId,
    conversationId: input.conversationId,
    direction: "outgoing",
    kind: input.kind,
    plaintext: "",
    status: "uploading",
    senderDeviceId: local?.deviceId ?? "local-device",
    createdAt,
    attachmentId: tempId,
  };
  await ctx.messageStore.insert(message);
  const disappearing = ctx.getDisappearing();
  if (disappearing) {
    const ttlSec = await disappearing.ttlFor(input.groupId ?? input.conversationId);
    await disappearing.trackOutgoing({ id: messageId, conversationId: input.conversationId, isGroup: !!input.groupId }, ttlSec, createdAt);
  }
  await ctx.attachmentStore.upsert({
    attachmentId: tempId,
    messageId,
    kind: input.kind,
    mimeType: input.mimeType,
    plainSizeBytes: size,
    durationMs: input.durationMs,
    width: input.width,
    height: input.height,
    chunkSize: 0,
    chunkCount: 0,
    mediaKey: key,
    noncePrefix,
    ...extra,
    sourceUri: input.uri,
    localUri: input.uri,
    groupId: input.groupId,
    transferState: "uploading",
    uploadedChunks: [],
    downloadedChunks: [],
    createdAt,
    updatedAt: createdAt,
  });

  let createdAttachmentId: string | null = null;
  try {
    const created = await createAttachmentMaybeAnonymous(
      ctx,
      input.groupId
        ? { groupId: input.groupId, sizeBytes: size }
        : conversation.peerServerDomain
          ? // Round 9: the remote recipient is not a local user; the server issues a capability token.
            { recipientUserId: conversation.peerUserId, sizeBytes: size, federated: true }
          : { recipientUserId: conversation.peerUserId, sizeBytes: size },
    );
    createdAttachmentId = created.attachmentId;
    const federationFields = federationFieldsFromCreate(ctx.federation !== null, created);

    const row: LocalAttachment = {
      attachmentId: created.attachmentId,
      messageId,
      kind: input.kind,
      mimeType: input.mimeType,
      plainSizeBytes: size,
      durationMs: input.durationMs,
      width: input.width,
      height: input.height,
      chunkSize: created.chunkSizeBytes,
      chunkCount: created.chunkCount,
      mediaKey: key,
      noncePrefix,
      ...extra,
      sourceUri: input.uri,
      localUri: input.uri,
      groupId: input.groupId,
      atRestEncrypted: false,
      transferState: "uploading",
      uploadedChunks: [],
      downloadedChunks: [],
      createdAt,
      updatedAt: Date.now(),
      ...federationFields,
      anonymousUploadToken: ctx.anonymousUploadTokens.get(created.attachmentId) ?? null,
    };
    await ctx.attachmentStore.upsert(row);
    await ctx.messageStore.updateAttachmentId(messageId, created.attachmentId);
    await ctx.attachmentStore.delete(tempId);

    const encryptedBlob = await uploadRemainingChunks(ctx, row, source);
    // Encrypt durable copy + delete plaintext source as soon as chunks exist.
    const atRestRow = await persistOutgoingAtRest(ctx, row, encryptedBlob);
    await finishOutgoingSignal(
      ctx,
      conversation,
      atRestRow,
      messageId,
      clientId,
      createdAt,
      encryptedBlob,
      input.groupId,
    );
  } catch (e) {
    if (e instanceof AnonymousAttachmentUploadPendingError) {
      const waitStatus = input.groupId ? "waiting_for_group_key" : "waiting_for_peer_key";
      await ctx.messageStore.updateStatus(messageId, waitStatus);
      const stored = await ctx.attachmentStore.getByMessageId(messageId);
      if (stored) {
        await ctx.attachmentStore.updateTransfer(stored.attachmentId, {
          transferState: "pending",
        });
      }
      ctx.onAnonymousUploadPending?.(messageId, input.groupId);
      return;
    }
    await ctx.messageStore.updateStatus(messageId, "failed");
    const stored = await ctx.attachmentStore.getByMessageId(messageId);
    const cleanupId = stored?.attachmentId ?? createdAttachmentId;
    if (cleanupId) {
      const sealedApi = ctx.getSealedSenderApi();
      const token = await resolveAnonymousUploadToken(ctx, cleanupId, stored).catch(() => undefined);
      if (sealedApi && token && typeof sealedApi.deleteAnonymousAttachment === "function") {
        await sealedApi.deleteAnonymousAttachment(token, cleanupId).catch(() => undefined);
      }
      if (stored) {
        await clearAnonymousUploadToken(ctx, stored.attachmentId).catch(() => undefined);
        await ctx.attachmentStore.updateTransfer(stored.attachmentId, {
          transferState: "failed",
          anonymousUploadToken: null,
        });
      } else {
        ctx.anonymousUploadTokens.delete(cleanupId);
      }
    }
    throw e instanceof Error ? e : new Error("Failed to send media");
  } finally {
    await source.close();
  }
}
