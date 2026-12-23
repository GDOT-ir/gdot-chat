import type { SealedSenderApi } from "@/lib/api/sealed-sender-api";
import type { AttachmentsApi } from "@/lib/api/attachments-api";
import { ApiError } from "@/lib/api/api-client";
import type { FederationClient } from "@/lib/federation/federation-client";
import {
  federatedDownloadErrorStatus,
  isTransientFederatedDownloadError,
} from "@/lib/federation/federation-client";
import { normalizeServerDomain } from "@/lib/federation/handle-parser";
import { base64UrlToBytes, bytesToBase64Url } from "@/lib/crypto/encoding";
import {
  decryptChunk,
  encryptChunk,
  generateMediaKey,
  generateNoncePrefix,
  plainChunkLength,
} from "@/lib/crypto/media-aead";
import { randomUUID } from "@/lib/crypto/random-id";
import type { IAttachmentStore } from "@/lib/db/attachment-store";
import type { IConversationStore } from "@/lib/db/conversation-store";
import type { IIdentityStore } from "@/lib/db/identity-store";
import type { IMessageStore } from "@/lib/db/message-store";
import type { IOutboxStore } from "@/lib/db/outbox-store";
import type { IMediaBlobCache } from "@/lib/media/media-blob-cache";
import { OUTBOX_TTL_MS } from "@/lib/session/outbox-constants";
import type { Clock } from "@/lib/session/inbound/constants";
import { systemClock } from "@/lib/session/inbound/constants";
import type {
  Conversation,
  LocalAttachment,
  LocalMessage,
} from "@/lib/db/types";
import {
  createOutputFile as defaultCreateOutputFile,
  openExistingFile as defaultOpenExistingFile,
  type RandomAccessFile,
} from "@/lib/media/chunk-file";
import {
  encodeMediaKey,
  encodeNoncePrefix,
  MAX_THUMBNAIL_BYTES,
  MEDIA_ALGORITHM,
  mediaPreviewLabel,
  sanitizeFileName,
  serializeMediaPayload,
  withExpiry,
  type MediaKind,
  type MediaPayload,
} from "@/lib/protocol/payload";
import type { DisappearingService } from "@/lib/session/disappearing/disappearing-service";
import {
  cipherChunkByteLength,
  cipherChunkOffset,
  cipherFileSize,
  isAtRestUri,
  MEDIA_AT_REST_EXT,
} from "@/lib/media/media-at-rest";
import {
  packCipherChunks,
  unpackCipherChunks,
} from "@/lib/media/media-pack";
import type { MediaPlaybackVault } from "@/lib/media/media-playback-vault";
import { useMediaStore } from "@/stores/media-store";
import { openSanitized, sanitizeMedia, MetadataStripError, type MediaSanitizer } from "@/lib/media/sanitize";
export { packCipherChunks, unpackCipherChunks } from "@/lib/media/media-pack";

export type SendMediaInput = {
  conversationId: string;
  uri: string;
  kind: MediaKind;
  mimeType: string;
  durationMs?: number;
  width?: number;
  height?: number;
  /** When set, create a group-scoped attachment and send Signal payload via Sender Keys. */
  groupId?: string;
  /** GC-15: original (sanitized) file name of a photo / file. */
  fileName?: string;
  /** GC-15: small JPEG preview, sent inside the encrypted descriptor. */
  thumbnail?: Uint8Array;
  /**
   * GC-15, files only: the user confirmed sending a type whose metadata cannot be removed.
   * Without it such a file is refused (UncleanableFileError) before anything is stored.
   */
  allowUnchecked?: boolean;
};

export type MediaFileAccess = {
  openExistingFile(uri: string): Promise<RandomAccessFile>;
  createOutputFile(
    attachmentId: string,
    extension: string,
    size: number,
  ): Promise<{ file: RandomAccessFile; uri: string }>;
};

export type MediaTransferExtras = {
  outboxStore?: IOutboxStore;
  mediaBlobCache?: IMediaBlobCache;
  clock?: Clock;
  /** Optional vault for persisting at-rest ciphertext / playback materialization. */
  mediaVault?: MediaPlaybackVault;
  /** Group fan-out for media Signal payload (Sender Keys). */
  sendGroupPlaintext?: (
    groupId: string,
    plaintext: string,
  ) => Promise<{ envelopeIds: string[] }>;
  /**
   * Phase 2 round 7: metadata stripping + audit run on every source before encryption
   * (default: the real one; fail closed). Tests of unrelated paths may pass their own.
   */
  sanitizer?: MediaSanitizer;
  /**
   * PERF-10 follow-up: federated media. When present, outgoing descriptors carry
   * (serverDomain, downloadToken) returned by our server, and incoming attachments whose
   * descriptor names a different server are downloaded per chunk through the federation proxy.
   */
  federation?: FederatedMediaAccess;
};

/**
 * PERF-10 follow-up: the slice of FederationClient the media pipeline needs, plus a lazy
 * provider of our own server's federation domain (used to tell "remote" from "our own" blobs).
 */
export interface FederatedMediaAccess {
  client: Pick<FederationClient, "downloadFederatedAttachment">;
  getLocalServerDomain: () => Promise<string | null>;
}

export class MediaTransferService {
  private readonly files: MediaFileAccess;
  private readonly outboxStore: IOutboxStore | null;
  private readonly mediaBlobCache: IMediaBlobCache | null;
  private readonly mediaVault: MediaPlaybackVault | null;
  private readonly clock: Clock;
  private readonly sanitizer: MediaSanitizer;
  private readonly federation: FederatedMediaAccess | null;
  private localServerDomainCache: string | null = null;
  private sendGroupPlaintext:
    | ((groupId: string, plaintext: string) => Promise<{ envelopeIds: string[] }>)
    | null;

  constructor(
    private readonly attachmentsApi: AttachmentsApi,
    private readonly messageStore: IMessageStore,
    private readonly attachmentStore: IAttachmentStore,
    private readonly conversationStore: IConversationStore,
    private readonly identityStore: IIdentityStore,
    private readonly sendSignal: (
      conversation: Conversation,
      plaintext: string,
    ) => Promise<{ envelopeId: string }>,
    files?: MediaFileAccess,
    extras?: MediaTransferExtras,
  ) {
    this.files = files ?? {
      openExistingFile: defaultOpenExistingFile,
      createOutputFile: defaultCreateOutputFile,
    };
    this.outboxStore = extras?.outboxStore ?? null;
    this.mediaBlobCache = extras?.mediaBlobCache ?? null;
    this.mediaVault = extras?.mediaVault ?? null;
    this.clock = extras?.clock ?? systemClock;
    this.sendGroupPlaintext = extras?.sendGroupPlaintext ?? null;
    this.sanitizer = extras?.sanitizer ?? sanitizeMedia;
    this.federation = extras?.federation ?? null;
  }

  private disappearing: (Pick<DisappearingService, "ttlFor" | "ttlOfMessage" | "trackOutgoing"> & Partial<Pick<DisappearingService, "registerExpiringFile">>) | null = null;

  /** Phase 2 round 6: stamp the chat's timer into media descriptors and track their expiry. */
  private sealedSenderApi: SealedSenderApi | null = null;
  private isSealedSenderEnabled: () => boolean = () => false;
  private anonymousUploadTokens = new Map<string, string>();

  setSealedSender(api: SealedSenderApi | null, isEnabled: () => boolean): void {
    this.sealedSenderApi = api;
    this.isSealedSenderEnabled = isEnabled;
  }

  private async createAttachmentMaybeAnonymous(
    req: { recipientUserId: string; sizeBytes: number; federated?: boolean } | { groupId: string; sizeBytes: number; federated?: boolean },
  ) {
    if (this.sealedSenderApi && this.isSealedSenderEnabled()) {
      try {
        const { uploadTokenBase64 } = await this.sealedSenderApi.issueAttachmentUploadToken(req);
        const created = await this.sealedSenderApi.createAnonymousAttachment(uploadTokenBase64, req);
        this.anonymousUploadTokens.set(created.attachmentId, uploadTokenBase64);
        return created;
      } catch {
        // Fall back to identified attachment upload if unsupported.
      }
    }
    return this.attachmentsApi.create(req);
  }

  private async putChunkMaybeAnonymous(attachmentId: string, index: number, bytes: Uint8Array, signal?: AbortSignal): Promise<void> {
    const token = this.anonymousUploadTokens.get(attachmentId);
    if (token && this.sealedSenderApi) {
      await this.sealedSenderApi.putAnonymousAttachmentChunk(token, attachmentId, index, bytes, signal);
      return;
    }
    await this.attachmentsApi.putChunk(attachmentId, index, bytes, signal);
  }

  private async completeMaybeAnonymous(attachmentId: string): Promise<void> {
    const token = this.anonymousUploadTokens.get(attachmentId);
    if (token && this.sealedSenderApi) {
      await this.sealedSenderApi.completeAnonymousAttachment(token, attachmentId);
      this.anonymousUploadTokens.delete(attachmentId);
      return;
    }
    await this.attachmentsApi.complete(attachmentId);
  }

  setDisappearing(svc: (Pick<DisappearingService, "ttlFor" | "ttlOfMessage" | "trackOutgoing"> & Partial<Pick<DisappearingService, "registerExpiringFile">>) | null): void {
    this.disappearing = svc;
  }

  setGroupPlaintextSender(
    fn: ((groupId: string, plaintext: string) => Promise<{ envelopeIds: string[] }>) | null,
  ): void {
    this.sendGroupPlaintext = fn;
  }

  async sendOutgoingMedia(input: SendMediaInput): Promise<void> {
    let conversation = await this.conversationStore.getById(
      input.conversationId,
    );
    if (!conversation && input.groupId) {
      const localId = await this.identityStore.getLocalIdentity();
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
    const local = await this.identityStore.getLocalIdentity();
    // Round 7 (D9 fail closed): strip location/device metadata and audit before anything is
    // stored, uploaded or encrypted. On refusal nothing is sent and the recording is deleted.
    let source: RandomAccessFile;
    try {
      source = await openSanitized(() => this.files.openExistingFile(input.uri), input.mimeType, this.sanitizer, {
        kind: input.kind,
        allowUnchecked: input.kind === "file" && input.allowUnchecked === true,
      });
    } catch (e) {
      if (e instanceof MetadataStripError) await this.mediaVault?.scrubPlaintextSource(input.uri, "");
      throw e;
    }
    const size = source.size;
    if (size <= 0) throw new Error("Recording is empty");
    const extra = {
      fileName: input.fileName ? sanitizeFileName(input.fileName) || undefined : undefined,
      thumbnail:
        input.thumbnail && input.thumbnail.byteLength > 0 && input.thumbnail.byteLength <= MAX_THUMBNAIL_BYTES
          ? input.thumbnail
          : undefined,
      metadataUnchecked: input.kind === "file" && input.allowUnchecked === true,
    };

    const key = generateMediaKey();
    const noncePrefix = generateNoncePrefix();
    const messageId = randomUUID();
    const clientId = randomUUID();
    const createdAt = this.clock();
    const tempId = `local-${randomUUID()}`;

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
    await this.messageStore.insert(message);
    if (this.disappearing) {
      const ttlSec = await this.disappearing.ttlFor(input.groupId ?? input.conversationId);
      await this.disappearing.trackOutgoing({ id: messageId, conversationId: input.conversationId, isGroup: !!input.groupId }, ttlSec, createdAt);
    }
    await this.attachmentStore.upsert({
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
      transferState: "uploading",
      uploadedChunks: [],
      downloadedChunks: [],
      createdAt,
      updatedAt: createdAt,
    });

    try {
      const created = await this.createAttachmentMaybeAnonymous(
        input.groupId
          ? { groupId: input.groupId, sizeBytes: size }
          : conversation.peerServerDomain
            ? // Round 9: the remote recipient is not a local user; the server issues a capability token.
              { recipientUserId: conversation.peerUserId, sizeBytes: size, federated: true }
            : { recipientUserId: conversation.peerUserId, sizeBytes: size },
      );
      const federationFields = this.federationFieldsFromCreate(created);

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
      };
      await this.attachmentStore.upsert(row);
      await this.messageStore.updateAttachmentId(messageId, created.attachmentId);
      await this.attachmentStore.delete(tempId);

      const encryptedBlob = await this.uploadRemainingChunks(row, source);
      // Encrypt durable copy + delete plaintext source as soon as chunks exist.
      const atRestRow = await this.persistOutgoingAtRest(row, encryptedBlob);
      await this.finishOutgoingSignal(
        conversation,
        atRestRow,
        messageId,
        clientId,
        createdAt,
        encryptedBlob,
        input.groupId,
      );
    } catch (e) {
      await this.messageStore.updateStatus(messageId, "failed");
      const stored = await this.attachmentStore.getByMessageId(messageId);
      if (stored) {
        await this.attachmentStore.updateTransfer(stored.attachmentId, {
          transferState: "failed",
        });
      }
      throw e instanceof Error ? e : new Error("Failed to send media");
    } finally {
      await source.close();
    }
  }

  async ingestIncomingMedia(params: {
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
  }): Promise<void> {
    const existing = await this.messageStore.getByServerEnvelopeId(
      params.serverEnvelopeId,
    );
    if (existing) return;

    if (params.payload.clientMessageId) {
      const byClient = await this.messageStore.getByClientId(
        params.payload.clientMessageId,
      );
      if (byClient) return;
    }

    const remote = await this.remoteFederationSource(params.payload.serverDomain, params.payload.downloadToken, params.payload.attachmentId);
    let transferState: LocalAttachment["transferState"] = "pending";
    // A blob on a remote server is not visible on our relay's /v1/attachments; its descriptor
    // sizes are authenticated by the per-chunk AES-GCM at download time instead.
    if (!remote) try {
      const status = await this.attachmentsApi.getStatus(
        params.payload.attachmentId,
      );
      if (
        status.sizeBytes !== params.payload.size ||
        status.chunkSizeBytes !== params.payload.chunkSize ||
        status.chunkCount !== params.payload.chunkCount
      ) {
        transferState = "failed";
      }
    } catch {
      transferState = "failed";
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
    await this.messageStore.insert(message);
    await this.attachmentStore.upsert({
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
        : {}),
    });
    if (params.ownCopy) {
      if (params.ownCopy.isGroup) return;
      const fresh = (await this.conversationStore.getById(params.conversation.id)) ?? params.conversation;
      if (params.createdAt >= fresh.lastMessageAt) {
        await this.conversationStore.upsert({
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
      const existing = await this.conversationStore.getById(params.conversation.id);
      if (existing && params.createdAt >= existing.lastMessageAt) {
        await this.conversationStore.upsert({
          ...existing,
          lastMessagePreview: mediaPreviewLabel(params.payload.kind),
          lastMessageAt: params.createdAt,
        });
      }
      return;
    }
    await this.conversationStore.upsert({
      ...params.conversation,
      lastMessagePreview: mediaPreviewLabel(params.payload.kind),
      lastMessageAt: params.createdAt,
      unreadCount: params.conversation.unreadCount + 1,
    });
  }

  async downloadAttachment(attachmentId: string): Promise<void> {
    const row = await this.attachmentStore.get(attachmentId);
    if (!row) throw new Error("Attachment not found");
    if (row.transferState === "available" && row.localUri && row.atRestEncrypted) {
      return;
    }

    const remote = await this.remoteFederationSource(row.serverDomain, row.downloadToken, attachmentId);
    if (!remote) {
      const status = await this.attachmentsApi.getStatus(attachmentId);
      if (
        status.sizeBytes !== row.plainSizeBytes ||
        status.chunkSizeBytes !== row.chunkSize ||
        status.chunkCount !== row.chunkCount
      ) {
        throw new Error(
          "Attachment metadata does not match the encrypted descriptor",
        );
      }
    }

    await this.messageStore.updateStatus(row.messageId, "downloading");
    await this.attachmentStore.updateTransfer(attachmentId, {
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
        ? { file: await this.files.openExistingFile(row.localUri), uri: row.localUri }
        : await this.files.createOutputFile(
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
              await this.federation!.client.downloadFederatedAttachment({
                serverDomain: remote.serverDomain,
                attachmentId,
                downloadToken: remote.downloadToken,
                chunk: i,
              })
            ).bytes
          : await this.attachmentsApi.getChunk(attachmentId, i);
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
        await this.attachmentStore.updateTransfer(attachmentId, {
          downloadedChunks: [...downloaded].sort((a, b) => a - b),
          localUri: dest.uri,
        });
      }
      await dest.file.close();
      // Federated blobs are not tracked per recipient on the sender's server.
      if (!remote) await this.attachmentsApi.downloadComplete(attachmentId);
      const current = await this.attachmentStore.get(attachmentId);
      if (current) {
        await this.attachmentStore.upsert({
          ...current,
          transferState: "available",
          localUri: dest.uri,
          atRestEncrypted: true,
          downloadedChunks: [...downloaded].sort((a, b) => a - b),
          updatedAt: Date.now(),
        });
      }
      await this.messageStore.updateStatus(row.messageId, "available");
    } catch (e) {
      await this.attachmentStore.updateTransfer(attachmentId, {
        transferState: "failed",
      });
      await this.messageStore.updateStatus(row.messageId, "download_failed");
      if ((e instanceof ApiError && e.status === 404) || (remote && federatedDownloadErrorStatus(e) === 404)) {
        throw new Error("This media is no longer available on the server.");
      }
      throw e instanceof Error ? e : new Error("Download failed");
    }
  }

  async resumeInterrupted(): Promise<void> {
    const rows = await this.attachmentStore.listIncomplete();
    for (const row of rows) {
      try {
        if (row.transferState === "uploading") {
          await this.resumeOutgoing(row);
          continue;
        }
        if (useMediaStore.getState().autoDownloadPolicy === "never") {
          // Phase 3 round 1: media we sent (synced from another own device) is always fetched.
          const m = await this.messageStore.getById(row.messageId);
          if (m?.direction !== "outgoing") continue;
        }
        await this.downloadAttachment(row.attachmentId);
      } catch {
        /* resume best-effort */
      }
    }
  }

  private async resumeOutgoing(row: LocalAttachment): Promise<void> {
    const message = await this.messageStore.getById(row.messageId);
    const conversationId = message?.conversationId ?? "";
    let conversation = await this.conversationStore.getById(conversationId);
    const groupId = row.groupId;
    if (!conversation && groupId) {
      const localId = await this.identityStore.getLocalIdentity();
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
      this.mediaVault
    ) {
      encryptedBlob = await this.uploadRemainingFromDurableCipher(row);
    } else if (row.sourceUri) {
      const sourceUri = row.sourceUri;
      let source: RandomAccessFile;
      try {
        source = await openSanitized(() => this.files.openExistingFile(sourceUri), row.mimeType, this.sanitizer, {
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
          await this.messageStore.updateStatus(row.messageId, "failed");
          await this.attachmentStore.updateTransfer(row.attachmentId, { transferState: "failed" });
          await this.mediaVault?.scrubPlaintextSource(sourceUri, "");
        }
        throw e;
      }
      try {
        encryptedBlob = await this.uploadRemainingChunks(row, source);
        working = await this.persistOutgoingAtRest(row, encryptedBlob);
      } finally {
        await source.close();
      }
    } else {
      return;
    }

    if (message && !message.serverEnvelopeId) {
      await this.finishOutgoingSignal(
        conversation,
        working,
        row.messageId,
        message.clientId,
        message.createdAt,
        encryptedBlob,
        groupId,
      );
    } else if (encryptedBlob.byteLength > 0 && this.mediaBlobCache && message) {
      await this.mediaBlobCache.put(
        message.clientId,
        encryptedBlob,
        this.clock(),
      );
    }
  }

  /** Upload missing chunks from packed at-rest ciphertext (no plaintext source). */
  private async uploadRemainingFromDurableCipher(
    row: LocalAttachment,
  ): Promise<Uint8Array> {
    if (!this.mediaVault || !row.localUri) {
      throw new Error("Durable ciphertext unavailable for resume");
    }
    const packed = await this.mediaVault.readDurablePacked(row.localUri);
    const chunks = unpackCipherChunks(packed, row.chunkCount);
    const status = await this.attachmentsApi.getStatus(row.attachmentId);
    const uploaded = new Set(status.uploadedChunks);
    for (let i = 0; i < row.chunkCount; i++) {
      const ciphertext = chunks[i]!;
      if (!uploaded.has(i)) {
        await this.putChunkMaybeAnonymous(row.attachmentId, i, ciphertext);
        uploaded.add(i);
        await this.attachmentStore.updateTransfer(row.attachmentId, {
          uploadedChunks: [...uploaded].sort((a, b) => a - b),
        });
      }
    }
    await this.completeMaybeAnonymous(row.attachmentId);
    return packed;
  }

  /**
   * Persist packed wire ciphertext under gdot-media, scrub plaintext sourceUri,
   * and mark the attachment at-rest. Safe to call more than once.
   */
  private async persistOutgoingAtRest(
    row: LocalAttachment,
    encryptedBlob: Uint8Array,
  ): Promise<LocalAttachment> {
    if (encryptedBlob.byteLength === 0 || !this.mediaVault) {
      return row;
    }
    if (row.atRestEncrypted && row.localUri && isAtRestUri(row.localUri)) {
      await this.mediaVault.scrubPlaintextSource(row.sourceUri, row.localUri);
      if (row.sourceUri) {
        const cleared = { ...row, sourceUri: undefined, updatedAt: Date.now() };
        await this.attachmentStore.upsert(cleared);
        return cleared;
      }
      return row;
    }

    const durableUri = await this.mediaVault.persistPackedCipher(
      row.attachmentId,
      encryptedBlob,
    );
    await this.mediaVault.scrubPlaintextSource(row.sourceUri, durableUri);
    const next: LocalAttachment = {
      ...row,
      localUri: durableUri,
      sourceUri: undefined,
      atRestEncrypted: true,
      updatedAt: Date.now(),
    };
    await this.attachmentStore.upsert(next);
    await this.disappearing?.registerExpiringFile?.(durableUri, { messageId: row.messageId, attachmentId: row.attachmentId }).catch(() => undefined);
    return next;
  }

  private async uploadRemainingChunks(
    row: LocalAttachment,
    source: RandomAccessFile,
  ): Promise<Uint8Array> {
    const status = await this.attachmentsApi.getStatus(row.attachmentId);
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
        await this.putChunkMaybeAnonymous(row.attachmentId, i, ciphertext);
        uploaded.add(i);
        await this.attachmentStore.updateTransfer(row.attachmentId, {
          uploadedChunks: [...uploaded].sort((a, b) => a - b),
        });
      }
    }
    await this.completeMaybeAnonymous(row.attachmentId);
    return packCipherChunks(cipherChunks);
  }

  private async finishOutgoingSignal(
    conversation: Conversation,
    row: LocalAttachment,
    messageId: string,
    clientMessageId: string,
    createdAt: number,
    encryptedBlob: Uint8Array,
    groupId?: string,
  ): Promise<void> {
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
    await this.messageStore.updateStatus(messageId, "sending");
    const plaintext = withExpiry(serializeMediaPayload(descriptor), (await this.disappearing?.ttlOfMessage(messageId)) ?? 0);
    // Persist .genc + scrub plaintext source before Signal post so a failed
    // send / crash never leaves queued outgoing media as plaintext on disk.
    const atRestRow = await this.persistOutgoingAtRest(row, encryptedBlob);
    let envelopeId: string;
    if (groupId) {
      if (!this.sendGroupPlaintext) {
        throw new Error("Group media sender is not configured");
      }
      const result = await this.sendGroupPlaintext(groupId, plaintext);
      envelopeId = result.envelopeIds[0] ?? clientMessageId;
    } else {
      const sent = await this.sendSignal(conversation, plaintext);
      envelopeId = sent.envelopeId;
    }

    await this.messageStore.updateServerEnvelopeId(messageId, envelopeId);
    await this.messageStore.updateStatus(messageId, "sent");

    const durableUri = atRestRow.localUri ?? atRestRow.sourceUri;
    const current = await this.attachmentStore.get(row.attachmentId);
    if (current) {
      await this.attachmentStore.upsert({
        ...current,
        ...atRestRow,
        transferState: "available",
        localUri: durableUri,
        groupId: groupId ?? current.groupId ?? atRestRow.groupId,
        atRestEncrypted: atRestRow.atRestEncrypted ?? current.atRestEncrypted,
        sourceUri: undefined,
        updatedAt: Date.now(),
      });
    } else {
      await this.attachmentStore.updateTransfer(row.attachmentId, {
        transferState: "available",
        localUri: durableUri,
      });
    }
    if (!groupId) {
      await this.conversationStore.upsert({
        ...conversation,
        lastMessagePreview: mediaPreviewLabel(row.kind),
        lastMessageAt: createdAt,
      });
    }

    let blobCached = false;
    if (this.mediaBlobCache && encryptedBlob.byteLength > 0) {
      const result = await this.mediaBlobCache.put(
        clientMessageId,
        encryptedBlob,
        this.clock(),
      );
      blobCached = result === "stored";
    }
    if (this.outboxStore) {
      await this.outboxStore.upsertPending({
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

  /**
   * Full media resend path: decrypt cached ciphertext under the old attachment id,
   * create a new server attachment, re-encrypt under the new id, upload, return
   * an updated descriptor (same media key / nonce).
   */
  async reuploadFromCachedCiphertext(params: {
    conversation: Conversation;
    clientMessageId: string;
    descriptor: MediaPayload;
    ciphertext: Uint8Array;
  }): Promise<MediaPayload> {
    const { conversation, descriptor, ciphertext } = params;
    const key = base64UrlToBytes(descriptor.key);
    const noncePrefix = base64UrlToBytes(descriptor.noncePrefix);
    const chunks = unpackCipherChunks(ciphertext, descriptor.chunkCount);

    const created = await this.createAttachmentMaybeAnonymous({
      recipientUserId: conversation.peerUserId,
      sizeBytes: descriptor.size,
    });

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
      await this.putChunkMaybeAnonymous(created.attachmentId, i, newCipher);
    }
    await this.completeMaybeAnonymous(created.attachmentId);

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
    const fresh = this.federationFieldsFromCreate(created);
    if (fresh.serverDomain && fresh.downloadToken) {
      next.serverDomain = fresh.serverDomain;
      next.downloadToken = fresh.downloadToken;
    }
    return next;
  }

  private federationFieldsFromCreate(created: {
    federationDownloadToken?: string | null;
    serverDomain?: string | null;
  }): { serverDomain?: string; downloadToken?: string } {
    if (!this.federation) return {};
    const domain = normalizeServerDomain(created.serverDomain ?? null);
    const token = created.federationDownloadToken?.trim();
    return domain && token ? { serverDomain: domain, downloadToken: token } : {};
  }

  private async localServerDomain(): Promise<string | null> {
    if (this.localServerDomainCache) return this.localServerDomainCache;
    try {
      const d = normalizeServerDomain(await this.federation!.getLocalServerDomain());
      if (d) this.localServerDomainCache = d;
      return d;
    } catch {
      return null;
    }
  }

  /**
   * Returns the remote source when this attachment must be fetched through federation:
   * federation is wired, the descriptor carries a domain + token, and that domain is not ours.
   * If our own domain cannot be resolved (status endpoint unreachable), ask our relay whether it
   * has the blob: if it does, it is local; if it answers 404/410/403, it lives on the remote server.
   */
  private async remoteFederationSource(
    serverDomain: string | null | undefined,
    downloadToken: string | null | undefined,
    attachmentId?: string,
  ): Promise<{ serverDomain: string; downloadToken: string } | null> {
    if (!this.federation) return null;
    const domain = normalizeServerDomain(serverDomain ?? null);
    const token = downloadToken?.trim();
    if (!domain || !token) return null;
    const local = await this.localServerDomain();
    if (local) return local === domain ? null : { serverDomain: domain, downloadToken: token };
    if (attachmentId) {
      try {
        await this.attachmentsApi.getStatus(attachmentId);
        return null;
      } catch (e) {
        if (e instanceof ApiError && (e.status === 404 || e.status === 410 || e.status === 403)) {
          return { serverDomain: domain, downloadToken: token };
        }
        return null;
      }
    }
    return { serverDomain: domain, downloadToken: token };
  }

  async attachmentExists(attachmentId: string): Promise<boolean> {
    try {
      await this.attachmentsApi.getStatus(attachmentId);
      return true;
    } catch (e) {
      if (e instanceof ApiError && (e.status === 404 || e.status === 410)) {
        return false;
      }
      throw e;
    }
  }
}

