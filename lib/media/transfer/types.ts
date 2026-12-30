/**
 * Shared types and runtime context for MediaTransferService modules.
 */
import type { AttachmentsApi } from "@/lib/api/attachments-api";
import type { SealedSenderApi } from "@/lib/api/sealed-sender-api";
import type { IAttachmentStore } from "@/lib/db/attachment-store";
import type { IConversationStore } from "@/lib/db/conversation-store";
import type { IIdentityStore } from "@/lib/db/identity-store";
import type { IMessageStore } from "@/lib/db/message-store";
import type { IOutboxStore } from "@/lib/db/outbox-store";
import type { Conversation } from "@/lib/db/types";
import type { FederationClient } from "@/lib/federation/federation-client";
import type { RandomAccessFile } from "@/lib/media/chunk-file";
import type { IMediaBlobCache } from "@/lib/media/media-blob-cache";
import type { MediaPlaybackVault } from "@/lib/media/media-playback-vault";
import type { MediaSanitizer } from "@/lib/media/sanitize";
import type { MediaKind } from "@/lib/protocol/payload";
import type { DisappearingService } from "@/lib/session/disappearing/disappearing-service";
import type { Clock } from "@/lib/session/inbound/constants";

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
  /** True when this group invite is still waiting for the user to accept it. */
  isGroupInvitePending?: (groupId: string) => Promise<boolean>;
};

/**
 * PERF-10 follow-up: the slice of FederationClient the media pipeline needs, plus a lazy
 * provider of our own server's federation domain (used to tell "remote" from "our own" blobs).
 */
export interface FederatedMediaAccess {
  client: Pick<FederationClient, "downloadFederatedAttachment">;
  getLocalServerDomain: () => Promise<string | null>;
}

export type DisappearingMediaHooks = Pick<
  DisappearingService,
  "ttlFor" | "ttlOfMessage" | "trackOutgoing"
> &
  Partial<Pick<DisappearingService, "registerExpiringFile">>;

export interface RemoteFederationSource {
  serverDomain: string;
  downloadToken: string;
}

/**
 * Live context passed from MediaTransferService to stage functions so setters
 * and caches always reflect current facade state.
 */
export interface MediaTransferCtx {
  readonly attachmentsApi: AttachmentsApi;
  readonly messageStore: IMessageStore;
  readonly attachmentStore: IAttachmentStore;
  readonly conversationStore: IConversationStore;
  readonly identityStore: IIdentityStore;
  readonly sendSignal: (
    conversation: Conversation,
    plaintext: string,
  ) => Promise<{ envelopeId: string }>;
  readonly files: MediaFileAccess;
  readonly outboxStore: IOutboxStore | null;
  readonly mediaBlobCache: IMediaBlobCache | null;
  readonly mediaVault: MediaPlaybackVault | null;
  readonly clock: Clock;
  readonly sanitizer: MediaSanitizer;
  readonly federation: FederatedMediaAccess | null;
  readonly isGroupInvitePending: ((groupId: string) => Promise<boolean>) | null;
  readonly anonymousUploadTokens: Map<string, string>;
  getLocalServerDomainCache(): string | null;
  setLocalServerDomainCache(domain: string | null): void;
  getDisappearing(): DisappearingMediaHooks | null;
  getSealedSenderApi(): SealedSenderApi | null;
  isSealedSenderEnabled(): boolean;
  onAnonymousUploadPending?(messageId: string, groupId?: string): void;
  /** Single-flight registry: one running transfer per attachment / outgoing message. */
  transferFlights?: TransferFlights;
  getSendGroupPlaintext():
    | ((groupId: string, plaintext: string) => Promise<{ envelopeIds: string[] }>)
    | null;
}

/** In-flight transfers keyed by "dl:<attachmentId>" or "ul:<messageId>". */
export type TransferFlights = Map<string, Promise<unknown>>;
