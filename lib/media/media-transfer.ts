/**
 * MediaTransferService facade. Pipeline stages live under `./transfer/`.
 */
import type { AttachmentsApi } from "@/lib/api/attachments-api";
import type { SealedSenderApi } from "@/lib/api/sealed-sender-api";
import type { IAttachmentStore } from "@/lib/db/attachment-store";
import type { IConversationStore } from "@/lib/db/conversation-store";
import type { IIdentityStore } from "@/lib/db/identity-store";
import type { IMessageStore } from "@/lib/db/message-store";
import type { IOutboxStore } from "@/lib/db/outbox-store";
import type { Conversation, LocalAttachment } from "@/lib/db/types";
import {
  createOutputFile as defaultCreateOutputFile,
  openExistingFile as defaultOpenExistingFile,
} from "@/lib/media/chunk-file";
import type { IMediaBlobCache } from "@/lib/media/media-blob-cache";
import type { MediaPlaybackVault } from "@/lib/media/media-playback-vault";
import { sanitizeMedia, type MediaSanitizer } from "@/lib/media/sanitize";
import type { MediaPayload } from "@/lib/protocol/payload";
import type { DisappearingService } from "@/lib/session/disappearing/disappearing-service";
import { systemClock, type Clock } from "@/lib/session/inbound/constants";
import {
  AnonymousAttachmentUploadPendingError,
  reuploadFromCachedCiphertext as reuploadFromCachedCiphertextImpl,
} from "./transfer/chunks-and-crypto";
import { attachmentExists as attachmentExistsImpl } from "./transfer/federation";
import {
  downloadAttachment as downloadAttachmentImpl,
  ingestIncomingMedia as ingestIncomingMediaImpl,
  resumeInterrupted as resumeInterruptedImpl,
  resumeOutgoing as resumeOutgoingImpl,
} from "./transfer/incoming-and-resume";
import { sendOutgoingMedia as sendOutgoingMediaImpl } from "./transfer/outgoing";
import type {
  DisappearingMediaHooks,
  FederatedMediaAccess,
  MediaFileAccess,
  MediaTransferCtx,
  MediaTransferExtras,
  SendMediaInput,
} from "./transfer/types";

export { packCipherChunks, unpackCipherChunks } from "@/lib/media/media-pack";
export type {
  FederatedMediaAccess,
  MediaFileAccess,
  MediaTransferExtras,
  SendMediaInput,
};

export class MediaTransferService {
  private readonly files: MediaFileAccess;
  private readonly outboxStore: IOutboxStore | null;
  private readonly mediaBlobCache: IMediaBlobCache | null;
  private readonly mediaVault: MediaPlaybackVault | null;
  private readonly clock: Clock;
  private readonly sanitizer: MediaSanitizer;
  private readonly isGroupInvitePending: ((groupId: string) => Promise<boolean>) | null;
  private readonly federation: FederatedMediaAccess | null;
  private localServerDomainCache: string | null = null;
  private sendGroupPlaintext:
    | ((groupId: string, plaintext: string) => Promise<{ envelopeIds: string[] }>)
    | null;
  private disappearing: DisappearingMediaHooks | null = null;
  /** Phase 2 round 6: stamp the chat's timer into media descriptors and track their expiry. */
  private sealedSenderApi: SealedSenderApi | null = null;
  private isSealedSenderEnabled: () => boolean = () => false;
  private anonymousUploadTokens = new Map<string, string>();
  private readonly uploadBackoff = new Map<string, { attempts: number; nextRetryAt: number }>();
  private uploadFlushInFlight: Promise<{ flushed: number; waiting: number }> | null = null;
  private readonly ctx: MediaTransferCtx;
  private readonly transferFlights = new Map<string, Promise<unknown>>();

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
    this.isGroupInvitePending = extras?.isGroupInvitePending ?? null;
    this.ctx = {
      attachmentsApi: this.attachmentsApi,
      messageStore: this.messageStore,
      attachmentStore: this.attachmentStore,
      conversationStore: this.conversationStore,
      identityStore: this.identityStore,
      sendSignal: this.sendSignal,
      files: this.files,
      outboxStore: this.outboxStore,
      mediaBlobCache: this.mediaBlobCache,
      mediaVault: this.mediaVault,
      clock: this.clock,
      sanitizer: this.sanitizer,
      federation: this.federation,
      isGroupInvitePending: this.isGroupInvitePending,
      anonymousUploadTokens: this.anonymousUploadTokens,
      transferFlights: this.transferFlights,
      getLocalServerDomainCache: () => this.localServerDomainCache,
      setLocalServerDomainCache: (d) => {
        this.localServerDomainCache = d;
      },
      getDisappearing: () => this.disappearing,
      getSealedSenderApi: () => this.sealedSenderApi,
      isSealedSenderEnabled: () => this.isSealedSenderEnabled(),
      onAnonymousUploadPending: (messageId) => this.recordAnonymousUploadPending(messageId),
      getSendGroupPlaintext: () => this.sendGroupPlaintext,
    };
  }

  setSealedSender(api: SealedSenderApi | null, isEnabled: () => boolean): void {
    this.sealedSenderApi = api;
    this.isSealedSenderEnabled = isEnabled;
  }

  setDisappearing(
    svc:
      | (Pick<DisappearingService, "ttlFor" | "ttlOfMessage" | "trackOutgoing"> &
          Partial<Pick<DisappearingService, "registerExpiringFile">>)
      | null,
  ): void {
    this.disappearing = svc;
  }

  setGroupPlaintextSender(
    fn: ((groupId: string, plaintext: string) => Promise<{ envelopeIds: string[] }>) | null,
  ): void {
    this.sendGroupPlaintext = fn;
  }

  async sendOutgoingMedia(input: SendMediaInput): Promise<void> {
    return sendOutgoingMediaImpl(this.ctx, input);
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
    return ingestIncomingMediaImpl(this.ctx, params);
  }

  async downloadAttachment(attachmentId: string): Promise<void> {
    return downloadAttachmentImpl(this.ctx, attachmentId);
  }

  private recordAnonymousUploadPending(messageId: string): void {
    const now = this.clock();
    const prev = this.uploadBackoff.get(messageId);
    const attempts = (prev?.attempts ?? 0) + 1;
    const delay = Math.min(10_000 * 2 ** (attempts - 1), 5 * 60 * 1000);
    this.uploadBackoff.set(messageId, { attempts, nextRetryAt: now + delay });
  }

  /** SEC-92: retry outgoing attachments held waiting for anonymous upload tokens with backoff. */
  async flushWaitingAnonymousUploads(force = false): Promise<{ flushed: number; waiting: number }> {
    if (this.uploadFlushInFlight) return this.uploadFlushInFlight;
    const run = (async () => {
      const now = this.clock();
      let flushed = 0;
      let waiting = 0;
      const rows = await this.attachmentStore.listIncomplete();
      for (const row of rows) {
        if (row.transferState !== "pending" && row.transferState !== "uploading") continue;
        const msg = await this.messageStore.getById(row.messageId);
        if (!msg || msg.direction !== "outgoing") continue;
        if (msg.status !== "waiting_for_peer_key" && msg.status !== "waiting_for_group_key") continue;
        const state = this.uploadBackoff.get(row.messageId);
        if (!force && state && state.nextRetryAt > now) {
          waiting++;
          continue;
        }
        try {
          await resumeOutgoingImpl(this.ctx, row);
          this.uploadBackoff.delete(row.messageId);
          flushed++;
        } catch (e) {
          if (e instanceof AnonymousAttachmentUploadPendingError) {
            waiting++;
          } else {
            this.recordAnonymousUploadPending(row.messageId);
            waiting++;
          }
        }
      }
      return { flushed, waiting };
    })();
    this.uploadFlushInFlight = run;
    try {
      return await run;
    } finally {
      this.uploadFlushInFlight = null;
    }
  }
  async resumeInterrupted(): Promise<void> {
    return resumeInterruptedImpl(this.ctx);
  }

  private async resumeOutgoing(row: LocalAttachment): Promise<void> {
    return resumeOutgoingImpl(this.ctx, row);
  }

  async reuploadFromCachedCiphertext(params: {
    conversation: Conversation;
    clientMessageId: string;
    descriptor: MediaPayload;
    ciphertext: Uint8Array;
  }): Promise<MediaPayload> {
    return reuploadFromCachedCiphertextImpl(this.ctx, params);
  }

  /** Forget in-flight transfer markers (called on lock). Running transfers settle on their own. */
  clearTransferFlights(): void {
    this.transferFlights.clear();
  }

  /** SEC-103: wipe all cached anonymous upload tokens from memory (called on sign-out). */
  clearAnonymousUploadTokens(): void {
    this.anonymousUploadTokens.clear();
  }

  async attachmentExists(attachmentId: string): Promise<boolean> {
    return attachmentExistsImpl(this.ctx, attachmentId);
  }
}
