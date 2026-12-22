import type { BlockedSender, IBlockedSenderStore } from "@/lib/db/blocked-sender-store";
import type { KtGossip } from "@/lib/identity/kt-verifier";
import type { MessagesApi } from "@/lib/api/messages-api";
import type { MessageEnvelopeDto } from "@/lib/api/api-types";
import type { SessionResetApi } from "@/lib/api/session-reset-api";
import { base64ToBytes, bytesToText, textToBytes } from "@/lib/crypto/encoding";
import { randomUUID } from "@/lib/crypto/random-id";
import { UNAUTHORIZED_MEMBER_TEXT } from "@/lib/identity/group-membership";
import type { SignalService } from "@/lib/crypto/signal-service";
import type { IConversationStore } from "@/lib/db/conversation-store";
import type { IEnvelopeAttemptStore } from "@/lib/db/envelope-attempt-store";
import type {
  IEnvelopeQuarantineStore,
  QuarantinedEnvelope,
} from "@/lib/db/envelope-quarantine-store";
import type { IMessageStore } from "@/lib/db/message-store";
import type { IOutboxStore } from "@/lib/db/outbox-store";
import type { IReactionStore } from "@/lib/db/reaction-store";
import type { Conversation, LocalMessage } from "@/lib/db/types";
import type { MediaTransferService } from "@/lib/media/media-transfer";
import type { DisappearingService } from "@/lib/session/disappearing/disappearing-service";
import { SealedSenderError } from "@/lib/crypto/sealed-sender";
import type { SealedSenderService } from "@/lib/session/sealed-sender-service";
import {
  expiryOf,
  mediaPreviewLabel as mediaLabel,
  parseSignalPlaintext,
  serializeReceiptPayload,
  type GroupControlPayload,
  type ReactionOp,
  type ReceiptPayload,
} from "@/lib/protocol/payload";
import type { IGroupStore } from "@/lib/db/group-store";
import type { IGroupReceiptStore } from "@/lib/db/group-receipt-store";
import { useMediaStore } from "@/stores/media-store";
import type { IOwnSyncStore } from "@/lib/db/own-sync-store";
import {
  clampReadAt,
  clampSentAt,
  isOwnSyncPlaintext,
  parseOwnSync,
  type ReadSyncItem,
  type SentTranscript,
} from "@/lib/protocol/own-sync";
import type { ControlPlaintextContext } from "@/lib/session/group-sender-key-service";

import {
  classifyDecryptError,
  shouldRequestSessionReset,
} from "./classify-decrypt-error";
import {
  GROUP_MISSING_KEY_MAX_HOLD_MS,
  MESSAGE_REQUEST_TTL_MS,
  SESSION_RESET_CLIENT_COOLDOWN_MS,
  UNDISPLAYABLE_MESSAGE_PLACEHOLDER,
  type Clock,
  systemClock,
} from "./constants";
import type { ReceiptRetryService } from "@/lib/session/receipt-retry";
import { isInvalidStructuredPayload, isUnknownGdotControlPlaintext } from "./structured-payload";
import { isQuietDbCancel } from "@/lib/db/db-errors";

export type InboundLogFn = (event: {
  envelopeId: string;
  errorClass: string;
  errorName: string;
}) => void;

export type SessionResetCooldown = {
  canSend(peerDeviceId: string, now: number, cooldownMs: number): boolean;
  markSent(peerDeviceId: string, now: number): void;
};

export type InboundProcessorDeps = {
  messagesApi: MessagesApi;
  signalService: SignalService;
  messageStore: IMessageStore;
  conversationStore: IConversationStore;
  reactionStore: IReactionStore;
  quarantineStore: IEnvelopeQuarantineStore;
  blockedSenderStore?: IBlockedSenderStore | null;
  onMessageRequestsChanged?: () => void;
  attemptStore: IEnvelopeAttemptStore;
  sessionResetApi: SessionResetApi;
  sessionResetCooldown: SessionResetCooldown;
  mediaTransfer: MediaTransferService | null;
  /** Encrypted local outbox for delivery receipts (optional in older tests). */
  outboxStore?: IOutboxStore | null;
  /**
   * Send an already-serialized Signal plaintext (e.g. receipt) without creating a UI row.
   * Used for E2EE delivery receipts after successful decrypt.
   */
  sendEncrypted?: (
    conversation: Conversation,
    plaintext: string,
  ) => Promise<void>;
  /**
   * When set, failed delivery receipts are persisted and retried with backoff.
   * Preferred over fire-and-forget sendEncrypted alone.
   */
  receiptRetry?: ReceiptRetryService | null;
  /** Fired when an outgoing message is marked delivered via receipt. */
  onMessageDelivered?: (conversationId: string, localMessageId: string) => void;
  /** Returns whether the app lock / DB is available for crypto + SQL. */
  isDbReady: () => boolean;
  clock?: Clock;
  logFailure?: InboundLogFn;
  onReactionApplied?: (conversationId: string) => void;
  /** Optional: resolve username for message requests when missing. */
  resolveUsername?: (userId: string) => Promise<string | null>;
  /**
   * Optional Sender Keys decrypt for group envelopes (messageType 4 + groupId).
   * Return missing_key to leave on server (retry after distribution arrives).
   */
  decryptGroupCiphertext?: (args: {
    groupId: string;
    senderUserId: string;
    senderDeviceId: string;
    ciphertextBase64: string;
  }) => Promise<{ text: string } | "missing_key" | "failed">;
  /**
   * Ingest sender-key control plaintext (distribution / request).
   * `ctx` is the AUTHENTICATED sender (Signal session address or server-attested
   * group envelope sender) and the channel it arrived on. SEC-01 / SEC-06.
   */
  ingestSenderKeyDistribution?: (
    plaintext: string,
    ctx: ControlPlaintextContext,
  ) => Promise<boolean>;
  /**
   * Step 8: own-device control traffic (USK request / share between this account's devices).
   * Our own devices always reach this path, even without a shared group.
   */
  ingestOwnDeviceControl?: (
    plaintext: string,
    ctx: ControlPlaintextContext,
  ) => Promise<boolean>;
  groupStore?: IGroupStore | null;
  groupReceiptStore?: IGroupReceiptStore | null;
  /** KT gossip (Phase 1 step 5): heads in incoming text/media payloads go to the KtVerifier. */
  ktGossip?: KtGossip | null;
  applyGroupControl?: (args: {
    groupId: string;
    event: GroupControlPayload["event"];
    actorUserId: string;
    subjectUserId?: string | null;
    name?: string | null;
    serverEnvelopeId?: string;
  }) => Promise<void>;
  localUserId?: () => string | null | Promise<string | null>;
  /** Phase 2 round 6: disappearing messages (timer messages, expiry tracking, tombstones). */
  disappearing?: DisappearingService | null;
  /** Phase 3 round 1: this device's id (own-device sync never accepts its own envelopes). */
  localDeviceId?: () => Promise<string | null>;
  /**
   * Phase 3 round 1: own-device sync state. When set, sent transcripts and read notices from our
   * own other devices are applied; without it they are dropped as before.
   */
  ownSyncStore?: IOwnSyncStore | null;
  /** Phase 3 round 1: read marks changed for these chats (badge / list refresh). */
  onReadStateChanged?: (conversationIds: string[]) => void;
  /** Round 6: optional sealed-sender unsealer & certificate verifier. */
  sealedSender?: SealedSenderService | null;
  /** Phase 3 round 1: a verified device of a contact (to create a chat started on another own device). */
  resolvePeerDeviceId?: (userId: string) => Promise<string | null>;
};

/** Parked read notices / receipts wait this long for their message (the relay keeps envelopes 7 days). */
export const OWN_SYNC_PARK_TTL_MS = 8 * 24 * 3600 * 1000;

/**
 * Quarantine `messageType` for a message-request row whose `ciphertext` column
 * already holds the UTF-8 plaintext (the Signal session advanced when we
 * decrypted it to look for group control traffic, so it can't be re-decrypted).
 * The row lives in SQLCipher like every other quarantined payload.
 */
export const PREDECRYPTED_QUARANTINE_MESSAGE_TYPE = 0;

export class InboundEnvelopeProcessor {
  private readonly clock: Clock;
  private deps: InboundProcessorDeps;

  constructor(deps: InboundProcessorDeps) {
    this.deps = deps;
    this.clock = deps.clock ?? systemClock;
  }

  setMediaTransfer(mediaTransfer: MediaTransferService | null): void {
    this.deps.mediaTransfer = mediaTransfer;
  }

  setDisappearing(svc: DisappearingService | null): void {
    this.deps.disappearing = svc;
  }

  setSealedSender(svc: SealedSenderService | null): void {
    this.deps.sealedSender = svc;
  }

  /** Expire stale message requests; wipe ciphertext. */
  async expireStaleMessageRequests(): Promise<void> {
    await this.deps.quarantineStore.expireBefore(this.clock());
  }

  async processEnvelope(env: MessageEnvelopeDto): Promise<void> {
    // Per-envelope isolation — never throw out to abort the batch.
    try {
      await this.processEnvelopeInner(env);
    } catch (e) {
      if (isQuietDbCancel(e)) {
        // Lock/close race: leave on server, retry after unlock (no ack).
        return;
      }
      const msg = e instanceof Error ? e.message : String(e);
      if (__DEV__) {
        console.warn("[InboundEnvelopeProcessor] envelope failed", env.id, msg);
      }
      this.deps.logFailure?.({
        envelopeId: env.id,
        errorClass: "unexpected",
        errorName: e instanceof Error ? e.name : "Error",
      });
    }
  }

  private emitMessageRequestsChanged(): void {
    try {
      this.deps.onMessageRequestsChanged?.();
    } catch {
      // Never let UI listener errors break inbound sync.
    }
  }

  async acceptMessageRequest(quarantineId: string): Promise<Conversation> {
    const conv = await this.acceptMessageRequestsFromSender([quarantineId]);
    if (!conv) throw new Error("Message request not found");
    return conv;
  }

  async acceptMessageRequestsFromSender(
    quarantineIds: string[],
  ): Promise<Conversation | null> {
    const idSet = new Set(quarantineIds);
    if (idSet.size === 0) return null;

    const all = await this.deps.quarantineStore.listPendingMessageRequests();
    const rows = all
      .filter((r) => idSet.has(r.id))
      .sort((a, b) => a.createdAt - b.createdAt);
    if (rows.length === 0) return null;

    let senderUserId: string | undefined;
    let username: string | null = null;
    for (let i = rows.length - 1; i >= 0; i--) {
      if (!senderUserId && rows[i]!.senderUserId) {
        senderUserId = rows[i]!.senderUserId;
      }
      if (!username && rows[i]!.senderUsername) {
        username = rows[i]!.senderUsername!;
      }
    }
    if (!senderUserId) throw new Error("Message request missing sender user");

    if (!username && this.deps.resolveUsername) {
      username = await this.deps.resolveUsername(senderUserId);
    }
    username = username ?? "unknown";

    const latestRow = rows[rows.length - 1]!;
    const existing = await this.deps.conversationStore.getByPeer(senderUserId);
    const conversation: Conversation =
      existing ??
      ({
        id: randomUUID(),
        peerUserId: senderUserId,
        peerUsername: username,
        peerDeviceId: latestRow.senderDeviceId,
        lastMessagePreview: "",
        lastMessageAt: 0,
        unreadCount: 0,
      } satisfies Conversation);

    if (!existing) {
      await this.deps.conversationStore.upsert(conversation);
    }

    const now = this.clock();
    for (const row of rows) {
      await this.deps.quarantineStore.updateStatus(row.id, "accepted", now);
      // Re-process locally (already acked on server).
      await this.decryptQuarantined(row, conversation);
    }

    this.emitMessageRequestsChanged();
    return conversation;
  }

  async rejectMessageRequest(quarantineId: string): Promise<void> {
    await this.rejectMessageRequestsFromSender([quarantineId]);
  }

  async rejectMessageRequestsFromSender(quarantineIds: string[]): Promise<void> {
    const idSet = new Set(quarantineIds);
    if (idSet.size === 0) return;

    const all = await this.deps.quarantineStore.listPendingMessageRequests();
    const rows = all.filter((r) => idSet.has(r.id));
    if (rows.length === 0) return;

    const now = this.clock();
    for (const row of rows) {
      await this.deps.quarantineStore.updateStatus(row.id, "rejected", now);
    }
    this.emitMessageRequestsChanged();
  }

  async blockSender(input: {
    senderUserId?: string;
    senderDeviceId?: string;
    senderUsername?: string;
    quarantineIds?: string[];
  }): Promise<BlockedSender> {
    if (!this.deps.blockedSenderStore) {
      throw new Error("Blocked sender store not configured");
    }
    const blocked = await this.deps.blockedSenderStore.block({
      senderUserId: input.senderUserId,
      senderDeviceId: input.senderDeviceId,
      senderUsername: input.senderUsername,
      blockedAtMs: this.clock(),
    });

    const idSet = new Set(input.quarantineIds ?? []);
    const targetUid = input.senderUserId?.trim().toLowerCase() || null;
    const targetDid = input.senderDeviceId?.trim().toLowerCase() || null;
    const all = await this.deps.quarantineStore.listPendingMessageRequests();
    const now = this.clock();
    let rejectedAny = false;
    for (const row of all) {
      const matchesId = idSet.has(row.id);
      const matchesUid =
        targetUid !== null &&
        row.senderUserId?.trim().toLowerCase() === targetUid;
      const matchesDid =
        targetDid !== null &&
        row.senderDeviceId?.trim().toLowerCase() === targetDid;
      if (matchesId || matchesUid || matchesDid) {
        await this.deps.quarantineStore.updateStatus(row.id, "rejected", now);
        rejectedAny = true;
      }
    }
    if (rejectedAny || idSet.size === 0) {
      this.emitMessageRequestsChanged();
    }
    return blocked;
  }

  listBlockedSenders(): Promise<BlockedSender[]> {
    if (!this.deps.blockedSenderStore) return Promise.resolve([]);
    return this.deps.blockedSenderStore.list();
  }

  async unblockSender(senderKey: string): Promise<void> {
    if (!this.deps.blockedSenderStore) return;
    await this.deps.blockedSenderStore.unblock(senderKey);
    this.emitMessageRequestsChanged();
  }

  listMessageRequests(): Promise<QuarantinedEnvelope[]> {
    return this.deps.quarantineStore.listPendingMessageRequests();
  }

  /** After user accepts a new identity key, retry quarantined envelopes for that peer. */
  async retryIdentityQuarantine(peerUserId: string): Promise<void> {
    const rows =
      await this.deps.quarantineStore.listPendingIdentityForPeer(peerUserId);
    for (const row of rows) {
      try {
        const conversation = row.conversationId
          ? await this.deps.conversationStore.getById(row.conversationId)
          : await this.deps.conversationStore.getByPeer(peerUserId);
        if (!conversation) {
          continue;
        }
        await this.decryptQuarantined(row, conversation);
      } catch (e) {
        if (__DEV__) {
          console.warn(
            "[InboundEnvelopeProcessor] identity quarantine retry failed",
            row.serverEnvelopeId,
            e instanceof Error ? e.message : e,
          );
        }
      }
    }
  }

  private async processEnvelopeInner(env: MessageEnvelopeDto): Promise<void> {
    if (!this.deps.isDbReady()) {
      // Transient: leave on server, retry after unlock.
      return;
    }

    // Round 6 & 7: unseal anonymous sealed-sender envelopes before any routing.
    let preDecryptedPlaintext: string | undefined;
    if (env.sealed) {
      if (!this.deps.sealedSender) {
        this.deps.logFailure?.({ envelopeId: env.id, errorClass: "permanent", errorName: "SealedSenderNotConfigured" });
        await this.deps.messagesApi.ack(env.id);
        return;
      }
      try {
        const unsealed = await this.deps.sealedSender.unsealInboundEnvelope(env);
        if (unsealed.isOwnGroupEcho) {
          // Sender own device was included in group fan-out to hide sender; drop echo copy.
          await this.deps.attemptStore.clear(env.id);
          await this.deps.messagesApi.ack(env.id);
          return;
        }
        env = unsealed.envelope;
        preDecryptedPlaintext = unsealed.decryptedPlaintext;
      } catch (e) {
        if (e instanceof SealedSenderError) {
          if (e.code === "MISSING_SENDER_KEY") {
            // Leave on server so it retries once the sender key distribution arrives.
            return;
          }
          this.deps.logFailure?.({ envelopeId: env.id, errorClass: "permanent", errorName: e.code });
          await this.deps.attemptStore.clear(env.id);
          await this.deps.messagesApi.ack(env.id);
          return;
        }
        throw e;
      }
    }

    if (env.groupId && env.messageType === 4) {
      if (preDecryptedPlaintext !== undefined) {
        await this.deps.attemptStore.clear(env.id);
        const groupConv: Conversation = {
          id: env.groupId,
          peerUserId: env.senderUserId,
          peerUsername: env.senderUserId.slice(0, 8),
          peerDeviceId: env.senderDeviceId,
          lastMessagePreview: "",
          lastMessageAt: 0,
          unreadCount: 0,
        };
        await this.dispatchPlaintext(env, groupConv, preDecryptedPlaintext, { channel: "group" });
        return;
      }
      await this.processGroupEnvelope(env);
      return;
    }

    if (
      this.deps.blockedSenderStore &&
      (await this.deps.blockedSenderStore.isBlocked({
        senderUserId: env.senderUserId || undefined,
        senderDeviceId: env.senderDeviceId || undefined,
      }))
    ) {
      await this.deps.attemptStore.clear(env.id);
      await this.deps.messagesApi.ack(env.id);
      return;
    }

    const conversation = await this.findConversationForSender(
      env.senderDeviceId,
      env.senderUserId || undefined,
    );
    if (!conversation) {
      if (await this.isGroupPeer(env.senderUserId)) {
        // BUG-01: group members (and our own linked devices) exchange sender-key
        // control traffic and group receipts 1:1 without being contacts.
        await this.processGroupPeerDirectEnvelope(env, preDecryptedPlaintext);
        return;
      }
      await this.quarantineMessageRequest(env, preDecryptedPlaintext);
      await this.deps.messagesApi.ack(env.id);
      return;
    }

    if (preDecryptedPlaintext !== undefined) {
      await this.deps.attemptStore.clear(env.id);
      await this.dispatchPlaintext(env, conversation, preDecryptedPlaintext);
      return;
    }

    let ciphertext: Uint8Array;
    try {
      ciphertext = base64ToBytes(env.ciphertextBase64);
    } catch (e) {
      await this.handlePermanentFailure(env, conversation, e, "corrupt_base64");
      return;
    }

    if (env.messageType !== 2 && env.messageType !== 3) {
      await this.handlePermanentFailure(
        env,
        conversation,
        new Error("Invalid message type"),
        "bad_message_type",
      );
      return;
    }

    let plaintext: string;
    try {
      plaintext = await this.deps.signalService.decryptIncoming(
        conversation.peerUserId,
        env.senderDeviceId,
        env.messageType,
        ciphertext,
      );
    } catch (e) {
      if (isQuietDbCancel(e)) {
        // Do not burn attempt budget or ack — retry after unlock.
        return;
      }
      await this.handleDecryptFailure(env, conversation, ciphertext, e);
      return;
    }

    await this.deps.attemptStore.clear(env.id);
    await this.dispatchPlaintext(env, conversation, plaintext);
  }

  private async handleDecryptFailure(
    env: MessageEnvelopeDto,
    conversation: Conversation,
    ciphertext: Uint8Array,
    error: unknown,
  ): Promise<void> {
    if (error instanceof Error && error.name === "UnverifiedSenderError" && !(error as { transient?: boolean }).transient) {
      // Step 9: not an active device of the sender's verified list — drop silently (alert raised).
      this.deps.logFailure?.({ envelopeId: env.id, errorClass: "permanent", errorName: error.name });
      await this.deps.attemptStore.clear(env.id);
      await this.deps.messagesApi.ack(env.id);
      return;
    }
    const trust = await this.deps.signalService.getIdentityTrust(
      conversation.peerUserId,
    );
    let kind = classifyDecryptError(error, { keyChanged: trust.keyChanged });
    const errorName = error instanceof Error ? error.name : "Error";
    const now = this.clock();

    if (kind === "needs_user") {
      await this.deps.quarantineStore.upsertPending({
        serverEnvelopeId: env.id,
        senderDeviceId: env.senderDeviceId,
        senderUserId: env.senderUserId || conversation.peerUserId,
        conversationId: conversation.id,
        kind: "identity_key",
        messageType: env.messageType,
        ciphertext,
        errorClass: "needs_user",
        errorName,
        createdAt: now,
      });
      this.deps.logFailure?.({
        envelopeId: env.id,
        errorClass: "needs_user",
        errorName,
      });
      await this.deps.messagesApi.ack(env.id);
      return;
    }

    const attempt = await this.deps.attemptStore.recordAttempt(
      env.id,
      kind,
      errorName,
      now,
    );

    if (kind === "transient" && this.deps.attemptStore.isExhausted(attempt, now)) {
      kind = "permanent";
    }

    if (kind === "transient") {
      this.deps.logFailure?.({
        envelopeId: env.id,
        errorClass: "transient",
        errorName,
      });
      // No ack — retry on next pull (caller may apply backoff).
      return;
    }

    // permanent
    if (shouldRequestSessionReset(error)) {
      await this.maybeSendSessionReset(conversation.peerDeviceId, now);
    }
    await this.handlePermanentFailure(env, conversation, error, errorName);
  }

  private async handlePermanentFailure(
    env: MessageEnvelopeDto,
    conversation: Conversation,
    error: unknown,
    errorName: string,
  ): Promise<void> {
    const name = error instanceof Error ? error.name : errorName;
    this.deps.logFailure?.({
      envelopeId: env.id,
      errorClass: "permanent",
      errorName: name,
    });
    await this.insertPlaceholder(conversation, env);
    await this.deps.attemptStore.clear(env.id);
    await this.deps.messagesApi.ack(env.id);
  }

  private async quarantineMessageRequest(
    env: MessageEnvelopeDto,
    preDecryptedPlaintext?: string,
  ): Promise<void> {
    const now = this.clock();
    let username: string | undefined;
    if (env.senderUserId && this.deps.resolveUsername) {
      username =
        (await this.deps.resolveUsername(env.senderUserId)) ?? undefined;
    }
    let ciphertext: Uint8Array;
    let messageType = env.messageType;
    if (preDecryptedPlaintext !== undefined) {
      ciphertext = textToBytes(preDecryptedPlaintext);
      messageType = PREDECRYPTED_QUARANTINE_MESSAGE_TYPE;
    } else {
      try {
        ciphertext = base64ToBytes(env.ciphertextBase64);
      } catch {
        ciphertext = new Uint8Array(0);
      }
    }
    await this.deps.quarantineStore.upsertPending({
      serverEnvelopeId: env.id,
      senderDeviceId: env.senderDeviceId,
      senderUserId: env.senderUserId || undefined,
      senderUsername: username,
      kind: "message_request",
      messageType,
      ciphertext,
      errorClass: "message_request",
      errorName: "unknown_sender",
      createdAt: now,
      expiresAt: now + MESSAGE_REQUEST_TTL_MS,
    });
    this.deps.logFailure?.({
      envelopeId: env.id,
      errorClass: "message_request",
      errorName: "unknown_sender",
    });
    this.emitMessageRequestsChanged();
  }

  private async decryptQuarantined(
    row: QuarantinedEnvelope,
    conversation: Conversation,
  ): Promise<void> {
    if (
      row.messageType === PREDECRYPTED_QUARANTINE_MESSAGE_TYPE &&
      row.ciphertext.length > 0
    ) {
      await this.dispatchPlaintext(
        {
          id: row.serverEnvelopeId,
          senderDeviceId: row.senderDeviceId,
          senderUserId: row.senderUserId ?? conversation.peerUserId,
          messageType: 2,
          ciphertextBase64: "",
          createdAt: new Date(row.createdAt).toISOString(),
        },
        conversation,
        bytesToText(row.ciphertext),
        { skipAck: true },
      );
      await this.deps.quarantineStore.updateStatus(
        row.id,
        "processed",
        this.clock(),
      );
      return;
    }
    if (row.ciphertext.length === 0) {
      await this.deps.quarantineStore.updateStatus(
        row.id,
        "processed",
        this.clock(),
      );
      return;
    }
    if (row.messageType !== 2 && row.messageType !== 3) {
      await this.insertPlaceholder(conversation, {
        id: row.serverEnvelopeId,
        senderDeviceId: row.senderDeviceId,
        senderUserId: row.senderUserId ?? conversation.peerUserId,
        messageType: row.messageType,
        createdAt: new Date(row.createdAt).toISOString(),
      });
      await this.deps.quarantineStore.updateStatus(
        row.id,
        "processed",
        this.clock(),
      );
      return;
    }
    try {
      const plaintext = await this.deps.signalService.decryptIncoming(
        conversation.peerUserId,
        row.senderDeviceId,
        row.messageType,
        row.ciphertext,
      );
      await this.dispatchPlaintext(
        {
          id: row.serverEnvelopeId,
          senderDeviceId: row.senderDeviceId,
          senderUserId: row.senderUserId ?? conversation.peerUserId,
          messageType: row.messageType,
          ciphertextBase64: "",
          createdAt: new Date(row.createdAt).toISOString(),
        },
        conversation,
        plaintext,
        { skipAck: true },
      );
      await this.deps.quarantineStore.updateStatus(
        row.id,
        "processed",
        this.clock(),
      );
    } catch (e) {
      const trust = await this.deps.signalService.getIdentityTrust(
        conversation.peerUserId,
      );
      const kind = classifyDecryptError(e, { keyChanged: trust.keyChanged });
      if (kind === "needs_user") {
        // Keep quarantined until user accepts again.
        return;
      }
      if (kind === "transient") {
        return;
      }
      await this.insertPlaceholder(conversation, {
        id: row.serverEnvelopeId,
        senderDeviceId: row.senderDeviceId,
        senderUserId: row.senderUserId ?? conversation.peerUserId,
        messageType: row.messageType,
        createdAt: new Date(row.createdAt).toISOString(),
      });
      await this.deps.quarantineStore.updateStatus(
        row.id,
        "processed",
        this.clock(),
      );
    }
  }

  /** True if the sender shares an active local group with us (or is us). */
  private async isGroupPeer(senderUserId: string | undefined): Promise<boolean> {
    if (senderUserId && ((this.deps.ingestOwnDeviceControl && this.deps.ingestSenderKeyDistribution) || this.deps.ownSyncStore)) {
      const self = (await this.deps.localUserId?.()) ?? null;
      if (self && self === senderUserId) return true;
    }
    if (
      !senderUserId ||
      !this.deps.groupStore ||
      !this.deps.ingestSenderKeyDistribution ||
      typeof this.deps.groupStore.listActiveGroupIdsForMember !== "function"
    ) {
      return false;
    }
    const theirs = await this.deps.groupStore.listActiveGroupIdsForMember(senderUserId);
    if (theirs.length === 0) return false;
    const localId = (await this.deps.localUserId?.()) ?? null;
    if (!localId) return false;
    if (localId === senderUserId) return true;
    const mine = new Set(
      await this.deps.groupStore.listActiveGroupIdsForMember(localId),
    );
    return theirs.some((g) => mine.has(g));
  }

  /**
   * 1:1 envelope from a group co-member with no conversation: decrypt, consume
   * sender-key control and group receipts; anything else becomes a normal
   * message request (stored pre-decrypted, never auto-accepted).
   */
  private async processGroupPeerDirectEnvelope(
    env: MessageEnvelopeDto,
    preDecryptedPlaintext?: string,
  ): Promise<void> {
    const conversation: Conversation = {
      id: `group-peer:${env.senderUserId}`,
      peerUserId: env.senderUserId,
      peerUsername: env.senderUserId.slice(0, 8),
      peerDeviceId: env.senderDeviceId,
      lastMessagePreview: "",
      lastMessageAt: 0,
      unreadCount: 0,
    };
    let plaintext: string;
    if (preDecryptedPlaintext !== undefined) {
      plaintext = preDecryptedPlaintext;
    } else {
      let ciphertext: Uint8Array;
      try {
        ciphertext = base64ToBytes(env.ciphertextBase64);
      } catch {
        await this.deps.messagesApi.ack(env.id);
        return;
      }
      if (env.messageType !== 2 && env.messageType !== 3) {
        await this.deps.messagesApi.ack(env.id);
        return;
      }
      try {
        plaintext = await this.deps.signalService.decryptIncoming(
          env.senderUserId,
          env.senderDeviceId,
          env.messageType,
          ciphertext,
        );
      } catch (e) {
        if (isQuietDbCancel(e)) return;
        const trust = await this.deps.signalService.getIdentityTrust(env.senderUserId);
        const kind = classifyDecryptError(e, { keyChanged: trust.keyChanged });
        const errorName = e instanceof Error ? e.name : "Error";
        if (kind === "transient") {
          const attempt = await this.deps.attemptStore.recordAttempt(
            env.id,
            kind,
            errorName,
            this.clock(),
          );
          if (!this.deps.attemptStore.isExhausted(attempt, this.clock())) return;
        }
        this.deps.logFailure?.({ envelopeId: env.id, errorClass: "permanent", errorName });
        if (shouldRequestSessionReset(e)) {
          await this.maybeSendSessionReset(env.senderDeviceId, this.clock());
        }
        await this.deps.attemptStore.clear(env.id);
        await this.deps.messagesApi.ack(env.id);
        return;
      }
    }
    await this.deps.attemptStore.clear(env.id);

    const ctx: ControlPlaintextContext = {
      senderUserId: env.senderUserId,
      senderDeviceId: env.senderDeviceId,
      channel: "direct",
    };
    if (this.deps.ingestOwnDeviceControl && (await this.deps.ingestOwnDeviceControl(plaintext, ctx))) {
      await this.deps.messagesApi.ack(env.id);
      return;
    }
    if (this.deps.ingestSenderKeyDistribution && (await this.deps.ingestSenderKeyDistribution(plaintext, ctx))) {
      await this.deps.messagesApi.ack(env.id);
      return;
    }
    // Phase 3 round 1: sent transcripts and read notices. Accepted only on this direct channel,
    // only from OUR OWN account (the Signal session address we decrypted with — the device gate
    // already refused anything not ACTIVE in our verified, MIK-pinned list) and never from this
    // device. Anything else claiming to be sync is consumed and dropped.
    if (isOwnSyncPlaintext(plaintext)) {
      const self = (await this.deps.localUserId?.()) ?? null;
      const myDevice = (await this.deps.localDeviceId?.()) ?? null;
      if (self && self === env.senderUserId && env.senderDeviceId !== myDevice && this.deps.ownSyncStore) {
        const outcome = await this.handleOwnSync(plaintext, env, self);
        if (outcome === "retry") return; // e.g. media service not ready yet: leave on the server
      }
      await this.deps.messagesApi.ack(env.id);
      return;
    }
    const parsed = parseSignalPlaintext(plaintext);
    if (parsed.kind === "timer") {
      // Only our own other devices may tell us a 1:1 chat's timer on this path.
      const self = (await this.deps.localUserId?.()) ?? null;
      if (self && self === env.senderUserId && parsed.payload.peerUserId && this.deps.disappearing) {
        const chat = await this.deps.conversationStore.getByPeer(parsed.payload.peerUserId);
        if (chat) {
          await this.deps.disappearing.applyIncomingTimer(
            parsed.payload,
            { conversationId: chat.id, isGroup: false },
            { userId: env.senderUserId, deviceId: env.senderDeviceId },
          );
        }
      }
      await this.deps.messagesApi.ack(env.id);
      return;
    }
    // A receipt is never user-visible content: apply group receipts from members, drop the rest
    // (e.g. delivery receipts our own other devices send for control traffic) — never a request.
    if (parsed.kind === "receipt") {
      const members = parsed.payload.groupId
        ? await this.deps.groupStore?.listMembers(parsed.payload.groupId, true)
        : undefined;
      if (parsed.payload.groupId && members?.some((m) => m.userId === env.senderUserId)) {
        await this.applyIncomingReceipt(
          conversation,
          parsed.payload,
          env.senderUserId,
          env.senderDeviceId,
        );
      }
      await this.deps.messagesApi.ack(env.id);
      return;
    }
    // Our own other devices are never "strangers": unknown content from them is dropped.
    const self = (await this.deps.localUserId?.()) ?? null;
    if (self && self === env.senderUserId) {
      await this.deps.messagesApi.ack(env.id);
      return;
    }
    // Ordinary 1:1 content from a non-contact → message request (consent still required).
    const now = this.clock();
    let username: string | undefined;
    if (this.deps.resolveUsername) {
      username = (await this.deps.resolveUsername(env.senderUserId)) ?? undefined;
    }
    await this.deps.quarantineStore.upsertPending({
      serverEnvelopeId: env.id,
      senderDeviceId: env.senderDeviceId,
      senderUserId: env.senderUserId,
      senderUsername: username,
      kind: "message_request",
      messageType: PREDECRYPTED_QUARANTINE_MESSAGE_TYPE,
      ciphertext: textToBytes(plaintext),
      errorClass: "message_request",
      errorName: "unknown_sender",
      createdAt: now,
      expiresAt: now + MESSAGE_REQUEST_TTL_MS,
    });
    this.deps.logFailure?.({
      envelopeId: env.id,
      errorClass: "message_request",
      errorName: "unknown_sender",
    });
    await this.deps.messagesApi.ack(env.id);
  }

  private async dispatchPlaintext(
    env: MessageEnvelopeDto,
    conversation: Conversation,
    plaintext: string,
    opts?: { skipAck?: boolean; channel?: ControlPlaintextContext["channel"] },
  ): Promise<void> {
    if (this.deps.ingestSenderKeyDistribution) {
      const channel = opts?.channel ?? "direct";
      // Authenticated sender: the Signal session address we decrypted with
      // (direct), or the server-attested envelope sender (group fan-out).
      const ctx: ControlPlaintextContext = {
        senderUserId:
          channel === "direct" ? conversation.peerUserId : env.senderUserId,
        senderDeviceId: env.senderDeviceId,
        channel,
      };
      const ingested = await this.deps.ingestSenderKeyDistribution(plaintext, ctx);
      if (ingested) {
        if (!opts?.skipAck) {
          await this.deps.messagesApi.ack(env.id);
        }
        return;
      }
    }
    // Own-device sync is only ever accepted from our own devices on the direct path without a
    // conversation (processGroupPeerDirectEnvelope); from a contact or a group it is dropped.
    if (isOwnSyncPlaintext(plaintext)) {
      if (!opts?.skipAck) await this.deps.messagesApi.ack(env.id);
      return;
    }
    // P2-07: unknown / future gdot.* control envelopes are consumed silently (never a chat bubble).
    if (isUnknownGdotControlPlaintext(plaintext)) {
      if (!opts?.skipAck) await this.deps.messagesApi.ack(env.id);
      return;
    }
    const parsed = parseSignalPlaintext(plaintext);

    if ((parsed.kind === "text" || parsed.kind === "media") && parsed.payload.kt && this.deps.ktGossip) {
      try {
        // Awaited so a fork alert is raised before the message is acked; never fails the message.
        await this.deps.ktGossip.incoming(parsed.payload.kt, {
          userId: env.senderUserId || conversation.peerUserId,
          deviceId: env.senderDeviceId,
          channel: opts?.channel ?? "direct",
        });
      } catch {
        // KT problems surface as identity alerts, not as lost messages.
      }
    }

    if (isInvalidStructuredPayload(plaintext, parsed)) {
      await this.insertPlaceholder(conversation, env, opts?.channel === "group" && !!env.groupId);
      if (!opts?.skipAck) await this.deps.messagesApi.ack(env.id);
      return;
    }

    const isGroupChannel = opts?.channel === "group";
    const disappearing = this.deps.disappearing ?? null;

    if (parsed.kind === "timer") {
      if (disappearing) {
        // Group timers only over the group channel (sender attested by the relay, admin checked);
        // 1:1 timers only from the contact of this conversation.
        const forGroup = isGroupChannel && !!env.groupId && (!parsed.payload.groupId || parsed.payload.groupId === env.groupId);
        const forDirect = !isGroupChannel && !parsed.payload.groupId;
        if (forGroup || forDirect) {
          await disappearing.applyIncomingTimer(
            parsed.payload,
            { conversationId: conversation.id, isGroup: forGroup },
            { userId: env.senderUserId || conversation.peerUserId, deviceId: env.senderDeviceId },
          );
        }
      }
      if (!opts?.skipAck) await this.deps.messagesApi.ack(env.id);
      return;
    }

    // Round 6: a message that already disappeared here never comes back on a re-delivery.
    if (disappearing && (parsed.kind === "text" || parsed.kind === "media" || parsed.kind === "legacy-text")) {
      const clientId = parsed.kind === "legacy-text" ? undefined : parsed.payload.clientMessageId;
      if (await disappearing.isGone({ serverEnvelopeId: env.id, clientId })) {
        if (!opts?.skipAck) await this.deps.messagesApi.ack(env.id);
        return;
      }
    }
    const ttlSec = expiryOf(parsed);
    // Phase 3 round 1: the relay fans our own group messages out to our other devices; such a
    // copy is OUR message (outgoing, no unread, sent-time disappearing rules), not someone else's.
    const selfId = isGroupChannel ? ((await this.deps.localUserId?.()) ?? null) : null;
    const fromOwnDevice = isGroupChannel && !!selfId && !!env.groupId && env.senderUserId === selfId;

    if (parsed.kind === "media") {
      if (!this.deps.mediaTransfer) {
        // Transient — leave on server if not yet acked.
        if (!opts?.skipAck) return;
        throw new Error("Media transfer is not initialized");
      }
      await this.deps.mediaTransfer.ingestIncomingMedia({
        conversation,
        payload: parsed.payload,
        senderDeviceId: env.senderDeviceId,
        senderUserId: env.senderUserId,
        serverEnvelopeId: env.id,
        createdAt: Date.parse(env.createdAt) || this.clock(),
        messageType: (env.messageType === 4 ? 4 : env.messageType) as 2 | 3 | 4,
        ...(fromOwnDevice ? { ownCopy: { isGroup: true } } : {}),
      });
      const row = await this.deps.messageStore.getByServerEnvelopeId(env.id);
      if (disappearing && ttlSec > 0) {
        if (row && row.direction === "incoming") {
          await disappearing.trackIncoming({ id: row.id, conversationId: row.conversationId, isGroup: isGroupChannel }, ttlSec, this.clock());
        } else if (row && fromOwnDevice) {
          await disappearing.trackOutgoing({ id: row.id, conversationId: row.conversationId, isGroup: true }, ttlSec, row.createdAt);
        }
      }
      if (row && isGroupChannel && env.groupId) {
        await this.touchGroupPreview(env.groupId, mediaLabel(parsed.payload.kind), row.createdAt);
      }
      if (row) await this.applyParkedReads(row);
      if (!opts?.skipAck) await this.deps.messagesApi.ack(env.id);
      // Decision 4: our own devices always fetch media we sent (the relay keeps it for them).
      // Skip auto-download if a parked own-device read notice already expired and purged this message.
      const stillPresent = !row || (await this.deps.messageStore.getById(row.id)) !== null;
      if (fromOwnDevice || (stillPresent && useMediaStore.getState().autoDownloadPolicy !== "never")) {
        void this.deps.mediaTransfer.downloadAttachment(
          parsed.payload.attachmentId,
        );
      }
      return;
    }

    if (parsed.kind === "receipt") {
      await this.applyIncomingReceipt(
        conversation,
        parsed.payload,
        env.senderUserId,
        env.senderDeviceId,
      );
      if (!opts?.skipAck) await this.deps.messagesApi.ack(env.id);
      return;
    }

    if (parsed.kind === "reaction") {
      await this.applyIncomingReaction(
        conversation,
        env.senderUserId || conversation.peerUserId,
        parsed.payload.op,
        parsed.payload.emoji,
        parsed.payload.targetServerEnvelopeId,
        parsed.payload.targetClientMessageId,
      );
      if (!opts?.skipAck) await this.deps.messagesApi.ack(env.id);
      return;
    }

    if (parsed.kind === "group_control") {
      if (env.groupId) {
        await this.applyIncomingGroupControl(
          env.groupId,
          env.senderUserId,
          parsed.payload,
          env.id,
        );
      }
      if (!opts?.skipAck) await this.deps.messagesApi.ack(env.id);
      return;
    }

    if (parsed.kind !== "text" && parsed.kind !== "legacy-text") {
      if (!opts?.skipAck) await this.deps.messagesApi.ack(env.id);
      return;
    }
    const text = parsed.kind === "text" ? parsed.payload.text : parsed.text;
    const clientMessageId =
      parsed.kind === "text" ? parsed.payload.clientMessageId : undefined;

    // Dedupe resends after session reset by stable sender client message id.
    if (clientMessageId) {
      const existing = await this.deps.messageStore.getByClientId(clientMessageId);
      if (existing) {
        // Group texts carry a client id since the round 9 flake fix; keep group receipts as they were (none on delivery).
        if (!env.groupId) await this.maybeSendDeliveryReceipt(conversation, [clientMessageId], env.groupId);
        if (!opts?.skipAck) await this.deps.messagesApi.ack(env.id);
        return;
      }
    }

    if (fromOwnDevice && env.groupId) {
      await this.insertOwnOutgoingText({
        conversationId: env.groupId,
        isGroup: true,
        text,
        clientId: clientMessageId,
        createdAt: Date.parse(env.createdAt) || this.clock(),
        ttlSec,
        env,
        selfId: selfId!,
      });
      if (!opts?.skipAck) await this.deps.messagesApi.ack(env.id);
      return;
    }

    const msg: LocalMessage = {
      id: randomUUID(),
      clientId: clientMessageId ?? randomUUID(),
      conversationId: conversation.id,
      direction: "incoming",
      kind: "text",
      plaintext: text,
      messageType: (env.messageType === 4 ? 4 : env.messageType) as 2 | 3 | 4,
      status: "delivered",
      senderDeviceId: env.senderDeviceId,
      senderUserId: env.senderUserId,
      serverEnvelopeId: env.id,
      createdAt: Date.parse(env.createdAt) || this.clock(),
    };
    await this.deps.messageStore.insert(msg);
    if (disappearing && ttlSec > 0) {
      await disappearing.trackIncoming({ id: msg.id, conversationId: msg.conversationId, isGroup: isGroupChannel }, ttlSec, this.clock());
    }
    const rawIncomingPreview = text.slice(0, 120);
    if (isGroupChannel && env.groupId) {
      // Group previews live in local_groups, not in the 1:1 conversations table.
      const storedGroupPreview = disappearing && ttlSec > 0
        ? await disappearing.sealPreviewIfExpiring(env.groupId, rawIncomingPreview, msg.id)
        : rawIncomingPreview;
      await this.touchGroupPreview(env.groupId, storedGroupPreview, msg.createdAt);
    } else {
      const storedDirectPreview = disappearing && ttlSec > 0
        ? await disappearing.sealPreviewIfExpiring(conversation.id, rawIncomingPreview, msg.id)
        : rawIncomingPreview;
      await this.deps.conversationStore.upsert({
        ...conversation,
        lastMessagePreview: storedDirectPreview,
        lastMessageAt: msg.createdAt,
        unreadCount: conversation.unreadCount + 1,
      });
    }
    await this.applyParkedReads(msg);
    if (clientMessageId && !env.groupId) {
      await this.maybeSendDeliveryReceipt(conversation, [clientMessageId], env.groupId);
    }
    if (!opts?.skipAck) await this.deps.messagesApi.ack(env.id);
  }

  private async insertPlaceholder(
    conversation: Conversation,
    env: Pick<
      MessageEnvelopeDto,
      "id" | "senderDeviceId" | "messageType" | "createdAt"
    > & { senderUserId?: string },
    isGroup = false,
  ): Promise<void> {
    const existing = await this.deps.messageStore.getByServerEnvelopeId(env.id);
    if (existing) return;
    const createdAt = Date.parse(env.createdAt) || this.clock();
    const msg: LocalMessage = {
      id: randomUUID(),
      clientId: randomUUID(),
      conversationId: conversation.id,
      direction: "incoming",
      kind: "text",
      plaintext: UNDISPLAYABLE_MESSAGE_PLACEHOLDER,
      messageType:
        env.messageType === 2 || env.messageType === 3
          ? env.messageType
          : undefined,
      status: "delivered",
      senderDeviceId: env.senderDeviceId,
      serverEnvelopeId: env.id,
      createdAt,
    };
    await this.deps.messageStore.insert(msg);
    if (isGroup) {
      await this.touchGroupPreview(conversation.id, UNDISPLAYABLE_MESSAGE_PLACEHOLDER, createdAt);
      return;
    }
    await this.deps.conversationStore.upsert({
      ...conversation,
      lastMessagePreview: UNDISPLAYABLE_MESSAGE_PLACEHOLDER.slice(0, 120),
      lastMessageAt: createdAt,
      unreadCount: conversation.unreadCount + 1,
    });
  }

  private async applyIncomingReaction(
    conversation: Conversation,
    senderUserId: string,
    op: ReactionOp,
    emoji: string,
    targetServerEnvelopeId: string,
    targetClientMessageId?: string,
  ): Promise<void> {
    // Group messages: each recipient device has its own server envelope id, so try the sender's
    // stable client id as well (present in reactions from apps with the round 9 fix and in group
    // texts sent by them).
    const target =
      (await this.deps.messageStore.getByServerEnvelopeId(targetServerEnvelopeId)) ??
      (targetClientMessageId ? await this.deps.messageStore.getByClientId(targetClientMessageId) : null) ??
      (await this.deps.messageStore.getByClientId(targetServerEnvelopeId));
    if (!target) {
      if (__DEV__) {
        console.warn(
          "[InboundEnvelopeProcessor] reaction for unknown envelope",
          targetServerEnvelopeId,
        );
      }
      return;
    }
    await this.deps.reactionStore.apply(target.id, emoji, senderUserId, op);
    this.deps.onReactionApplied?.(conversation.id);
  }


  private async applyIncomingReceipt(
    conversation: Conversation,
    payload: ReceiptPayload,
    senderUserId: string,
    senderDeviceId: string,
  ): Promise<void> {
    const kind = payload.kind ?? "delivered";
    const outbox = this.deps.outboxStore;
    const now = this.clock();
    const groupId = payload.groupId;

    for (const clientMessageId of payload.messageIds) {
      if (groupId && this.deps.groupReceiptStore) {
        await this.deps.groupReceiptStore.upsert({
          groupId,
          clientMessageId,
          fromUserId: senderUserId,
          fromDeviceId: senderDeviceId,
          kind,
          at: now,
        });
      }
      const local = await this.deps.messageStore.getByClientId(clientMessageId);
      if (!local && !groupId && this.deps.ownSyncStore && (kind === "delivered" || kind === "read")) {
        // Phase 3 round 1 / N4-14: a contact's receipt for a message another of our devices sent
        // can arrive before that device's transcript; park delivered and read under distinct keys
        // so a late delivered receipt can never overwrite a parked read receipt.
        await this.deps.ownSyncStore.park({
          key: (kind === "read" ? "rcpt_read:" : "rcpt:") + clientMessageId,
          kind: "receipt",
          data: { from: senderUserId, kind },
          expiresAt: now + OWN_SYNC_PARK_TTL_MS,
        });
      }
      if (local && local.direction === "outgoing") {
        if (kind === "read" && local.status !== "read") {
          await this.deps.messageStore.updateStatus(local.id, "read");
          this.deps.onMessageDelivered?.(conversation.id, local.id);
        } else if (
          kind === "delivered" &&
          local.status !== "delivered" &&
          local.status !== "read"
        ) {
          await this.deps.messageStore.updateStatus(local.id, "delivered");
          this.deps.onMessageDelivered?.(conversation.id, local.id);
        }
      }
      if (outbox && (kind === "delivered" || kind === "read")) {
        await outbox.markReceipted(clientMessageId, now);
      }
    }
    if (outbox) {
      await outbox.purgeReceipted();
    }
  }

  // ---------------------------------------------------------------------------------------------
  // Phase 3 round 1 — own-device sync
  // ---------------------------------------------------------------------------------------------

  private async handleOwnSync(plaintext: string, env: MessageEnvelopeDto, selfId: string): Promise<"done" | "retry"> {
    const parsed = parseOwnSync(plaintext);
    if (!parsed) return "done";
    if (parsed.kind === "sent") return this.ingestSentTranscript(parsed.payload, env, selfId);
    await this.applyReadSync(parsed.payload.items);
    return "done";
  }

  private async ingestSentTranscript(t: SentTranscript, env: MessageEnvelopeDto, selfId: string): Promise<"done" | "retry"> {
    if (t.to.toLowerCase() === selfId.toLowerCase()) return "done";
    const inner = parseSignalPlaintext(t.inner);
    if (inner.kind !== "text" && inner.kind !== "legacy-text" && inner.kind !== "media" && inner.kind !== "reaction") {
      return "done";
    }
    if (inner.kind === "media" && !this.deps.mediaTransfer) return "retry";
    const now = this.clock();
    const sentAt = clampSentAt(t.ts, Date.parse(env.createdAt) || now, now);
    const clientId = inner.kind === "legacy-text" || inner.kind === "reaction" ? undefined : inner.payload.clientMessageId;
    const ttlSec = expiryOf(inner);
    const disappearing = this.deps.disappearing ?? null;
    if (inner.kind !== "reaction") {
      // Already here (a resend), already disappeared here, or already expired: nothing to show.
      if (clientId && (await this.deps.messageStore.getByClientId(clientId))) return "done";
      if (disappearing && (await disappearing.isGone({ serverEnvelopeId: env.id, clientId }))) return "done";
      if (ttlSec > 0 && sentAt + ttlSec * 1000 <= now) return "done";
    }

    let conversation = await this.deps.conversationStore.getByPeer(t.to);
    if (!conversation) {
      // A chat we started on another device: we sent the first message, so no consent is needed.
      const deviceId = (await this.deps.resolvePeerDeviceId?.(t.to)) ?? null;
      if (!deviceId) return "done";
      const username = (await this.deps.resolveUsername?.(t.to)) ?? t.to.slice(0, 8);
      conversation = {
        id: randomUUID(),
        peerUserId: t.to,
        peerUsername: username,
        peerDeviceId: deviceId,
        lastMessagePreview: "",
        lastMessageAt: 0,
        unreadCount: 0,
      };
      await this.deps.conversationStore.upsert(conversation);
    }

    if (inner.kind === "reaction") {
      await this.applyIncomingReaction(
        conversation,
        selfId,
        inner.payload.op,
        inner.payload.emoji,
        inner.payload.targetServerEnvelopeId,
        inner.payload.targetClientMessageId,
      );
      return "done";
    }

    if (inner.kind === "media") {
      await this.deps.mediaTransfer!.ingestIncomingMedia({
        conversation,
        payload: inner.payload,
        senderDeviceId: env.senderDeviceId,
        senderUserId: selfId,
        serverEnvelopeId: env.id,
        createdAt: sentAt,
        messageType: (env.messageType === 3 ? 3 : 2) as 2 | 3,
        ownCopy: { isGroup: false },
      });
      const row = await this.deps.messageStore.getByServerEnvelopeId(env.id);
      if (row && disappearing && ttlSec > 0) {
        await disappearing.trackOutgoing({ id: row.id, conversationId: row.conversationId, isGroup: false }, ttlSec, row.createdAt);
      }
      if (row) await this.applyParkedReceipts(row);
      // Decision 4: our own devices always fetch media we sent.
      void this.deps.mediaTransfer!.downloadAttachment(inner.payload.attachmentId).catch(() => undefined);
      return "done";
    }

    await this.insertOwnOutgoingText({
      conversationId: conversation.id,
      isGroup: false,
      text: inner.kind === "text" ? inner.payload.text : inner.text,
      clientId,
      createdAt: sentAt,
      ttlSec,
      env,
      selfId,
    });
    return "done";
  }

  /** Our own message sent from another of our devices (1:1 transcript or group copy). */
  private async insertOwnOutgoingText(p: {
    conversationId: string;
    isGroup: boolean;
    text: string;
    clientId?: string;
    createdAt: number;
    ttlSec: number;
    env: MessageEnvelopeDto;
    selfId: string;
  }): Promise<void> {
    const msg: LocalMessage = {
      id: randomUUID(),
      clientId: p.clientId ?? randomUUID(),
      conversationId: p.conversationId,
      direction: "outgoing",
      kind: "text",
      plaintext: p.text,
      messageType: (p.env.messageType === 4 ? 4 : p.env.messageType === 3 ? 3 : 2) as 2 | 3 | 4,
      status: "sent",
      senderDeviceId: p.env.senderDeviceId,
      senderUserId: p.selfId,
      serverEnvelopeId: p.env.id,
      createdAt: p.createdAt,
    };
    await this.deps.messageStore.insert(msg);
    if (this.deps.disappearing && p.ttlSec > 0) {
      await this.deps.disappearing.trackOutgoing({ id: msg.id, conversationId: msg.conversationId, isGroup: p.isGroup }, p.ttlSec, p.createdAt);
    }
    if (p.isGroup) {
      await this.touchGroupPreview(p.conversationId, p.text, p.createdAt);
    } else {
      const fresh = await this.deps.conversationStore.getById(p.conversationId);
      if (fresh && p.createdAt >= fresh.lastMessageAt) {
        await this.deps.conversationStore.upsert({
          ...fresh,
          lastMessagePreview: p.text.slice(0, 120),
          lastMessageAt: p.createdAt,
        });
      }
    }
    await this.applyParkedReceipts(msg);
  }

  private async touchGroupPreview(groupId: string, preview: string, at: number): Promise<void> {
    const g = await this.deps.groupStore?.getGroup(groupId);
    if (g && at >= g.lastMessageAt) await this.deps.groupStore!.touchPreview(groupId, preview.slice(0, 120), at);
  }

  /** A contact's receipt that arrived before our transcript: apply it now. */
  private async applyParkedReceipts(msg: LocalMessage): Promise<void> {
    const store = this.deps.ownSyncStore;
    if (!store || msg.direction !== "outgoing") return;
    const rows = await store.takeParked(
      ["rcpt:" + msg.clientId, "rcpt_read:" + msg.clientId],
      this.clock(),
    );
    if (rows.length === 0) return;
    const hasRead = rows.some(
      (r) => (r.data as { kind?: string } | null)?.kind === "read",
    );
    if (hasRead && msg.status !== "read") {
      await this.deps.messageStore.updateStatus(msg.id, "read");
      this.deps.onMessageDelivered?.(msg.conversationId, msg.id);
    } else if (!hasRead && msg.status !== "delivered" && msg.status !== "read") {
      await this.deps.messageStore.updateStatus(msg.id, "delivered");
      this.deps.onMessageDelivered?.(msg.conversationId, msg.id);
    }
  }

  /** A read notice that arrived before its message: apply it now that the message is here. */
  private async applyParkedReads(msg: LocalMessage): Promise<void> {
    const store = this.deps.ownSyncStore;
    if (!store || msg.direction !== "incoming") return;
    const rows = await store.takeParked(["read:" + msg.clientId], this.clock());
    for (const r of rows) {
      const item = r.data as Partial<ReadSyncItem>;
      if (typeof item.c !== "string" || typeof item.a !== "number") continue;
      if (!(await this.readItemMatches({ c: item.c, g: item.g === true, s: item.s, m: msg.clientId, a: item.a }, msg))) continue;
      await this.applyReads([{ message: msg, readAtMs: clampReadAt(item.a, msg.createdAt, this.clock()) }], { isGroup: item.g === true });
    }
  }

  private async readItemMatches(item: ReadSyncItem, msg: LocalMessage): Promise<boolean> {
    if (msg.direction !== "incoming") return false;
    if (item.s && msg.senderUserId && item.s !== msg.senderUserId) return false;
    if (item.g) return msg.conversationId === item.c;
    const conv = await this.deps.conversationStore.getById(msg.conversationId);
    return !!conv && conv.peerUserId === item.c;
  }

  private async applyReadSync(items: ReadSyncItem[]): Promise<void> {
    const store = this.deps.ownSyncStore;
    if (!store) return;
    const now = this.clock();
    const direct: { message: LocalMessage; readAtMs: number }[] = [];
    const group: { message: LocalMessage; readAtMs: number }[] = [];
    for (const item of items) {
      const msg = await this.deps.messageStore.getByClientId(item.m);
      if (!msg) {
        await store.park({ key: "read:" + item.m, kind: "read", data: { ...item }, expiresAt: now + OWN_SYNC_PARK_TTL_MS });
        continue;
      }
      if (!(await this.readItemMatches(item, msg))) continue;
      (item.g ? group : direct).push({ message: msg, readAtMs: clampReadAt(item.a, msg.createdAt, now) });
    }
    if (direct.length) await this.applyReads(direct, { isGroup: false });
    if (group.length) await this.applyReads(group, { isGroup: true });
  }

  /**
   * Phase 3 round 1: mark incoming messages read (here or because another own device read them):
   * the read mark, the disappearing clock from the real read time, and the 1:1 unread badge.
   * Returns the messages that were not read before (idempotent).
   */
  async applyReads(
    entries: readonly { message: LocalMessage; readAtMs: number }[],
    opts: { isGroup: boolean },
  ): Promise<LocalMessage[]> {
    const store = this.deps.ownSyncStore;
    const incoming = entries.filter((e) => e.message.direction === "incoming" && e.message.kind !== "system");
    if (!store || incoming.length === 0) return [];
    const freshIds = new Set(
      await store.markRead(
        incoming.map((e) => ({ messageId: e.message.id, conversationId: e.message.conversationId, readAtMs: e.readAtMs })),
      ),
    );
    const disappearing = this.deps.disappearing;
    if (disappearing) {
      const byTime = new Map<number, string[]>();
      for (const e of incoming) {
        const list = byTime.get(e.readAtMs) ?? [];
        list.push(e.message.id);
        byTime.set(e.readAtMs, list);
      }
      for (const [at, ids] of byTime) await disappearing.markDisplayed(ids, at);
    }
    const fresh = incoming.filter((e) => freshIds.has(e.message.id)).map((e) => e.message);
    if (!opts.isGroup) {
      const byConversation = new Map<string, number>();
      for (const m of fresh) byConversation.set(m.conversationId, (byConversation.get(m.conversationId) ?? 0) + 1);
      for (const [conversationId, n] of byConversation) {
        const conv = await this.deps.conversationStore.getById(conversationId);
        if (!conv) continue;
        const unread = store.exactUnread ? await store.countUnread(conversationId) : Math.max(0, conv.unreadCount - n);
        if (unread !== conv.unreadCount) await this.deps.conversationStore.upsert({ ...conv, unreadCount: unread });
      }
    }
    if (fresh.length > 0) this.deps.onReadStateChanged?.([...new Set(fresh.map((m) => m.conversationId))]);
    return fresh;
  }

  private async applyIncomingGroupControl(
    groupId: string,
    senderUserId: string,
    payload: GroupControlPayload,
    serverEnvelopeId: string,
  ): Promise<void> {
    if (payload.actorUserId !== senderUserId) return;

    if (payload.event === "left") {
      const subject = payload.subjectUserId ?? payload.actorUserId;
      if (subject !== payload.actorUserId) return;
    } else {
      const members = await this.deps.groupStore?.listMembers(groupId, false);
      const actor = members?.find((m) => m.userId === payload.actorUserId);
      const group = await this.deps.groupStore?.getGroup(groupId);
      const localId = (await this.deps.localUserId?.()) ?? "";
      const actorIsAdmin =
        actor?.role === "admin" ||
        group?.createdByUserId === payload.actorUserId ||
        (group?.myRole === "admin" && payload.actorUserId === localId);
      if (!actorIsAdmin) return;
    }

    await this.deps.applyGroupControl?.({
      groupId,
      event: payload.event,
      actorUserId: payload.actorUserId,
      subjectUserId: payload.subjectUserId,
      name: payload.name,
      serverEnvelopeId,
    });
  }

  /**
   * Delivery receipt for a just-stored message. Never waits for the network: 1:1 receipts are
   * written to the durable retry queue (survives a crash / offline) and flushed in the
   * background, batched per conversation; group receipts (best effort, as before) are sent
   * fire-and-forget. The inbox loop moves straight on to the next envelope.
   */
  private async maybeSendDeliveryReceipt(
    conversation: Conversation,
    messageIds: string[],
    groupId?: string | null,
  ): Promise<void> {
    if (messageIds.length === 0) return;
    const retry = this.deps.receiptRetry;
    if (retry && !groupId) {
      try {
        await retry.enqueue(conversation, messageIds);
      } catch (e) {
        // Lock / close race: same as before — leave the envelope on the server (no ack).
        if (isQuietDbCancel(e)) throw e;
        if (__DEV__) {
          console.warn(
            "[InboundEnvelopeProcessor] delivery receipt enqueue failed",
            e instanceof Error ? e.message : e,
          );
        }
        return;
      }
      retry.requestFlush();
      return;
    }
    if (!this.deps.sendEncrypted) return;
    void this.deps
      .sendEncrypted(
        conversation,
        serializeReceiptPayload(messageIds, {
          kind: "delivered",
          ...(groupId ? { groupId } : {}),
        }),
      )
      .catch((e: unknown) => {
        if (__DEV__) {
          console.warn(
            "[InboundEnvelopeProcessor] delivery receipt send failed",
            e instanceof Error ? e.message : e,
          );
        }
      });
  }


  private async processGroupEnvelope(env: MessageEnvelopeDto): Promise<void> {
    const groupId = env.groupId!;
    if (this.deps.groupStore) {
      const members = await this.deps.groupStore.listMembers(groupId, false);
      const row = members.find((m) => m.userId === env.senderUserId);
      if (row?.authState === "quarantine") {
        const clientId = `unauth:${groupId}:${env.senderUserId}`;
        const existing = await this.deps.messageStore.getByClientId(clientId);
        if (!existing) {
          await this.deps.conversationStore.ensureGroupAnchor?.(groupId);
          const now = this.clock();
          await this.deps.messageStore.insert({
            id: randomUUID(),
            clientId,
            conversationId: groupId,
            direction: "incoming",
            kind: "text",
            plaintext: UNAUTHORIZED_MEMBER_TEXT,
            status: "delivered",
            senderDeviceId: "system",
            senderUserId: env.senderUserId,
            serverEnvelopeId: env.id,
            createdAt: now,
          });
          await this.deps.groupStore.touchPreview(groupId, UNAUTHORIZED_MEMBER_TEXT, now);
        }
        await this.deps.attemptStore.clear(env.id);
        await this.deps.messagesApi.ack(env.id);
        return;
      }
    }
    if (!this.deps.decryptGroupCiphertext) {
      return;
    }
    const result = await this.deps.decryptGroupCiphertext({
      groupId,
      senderUserId: env.senderUserId,
      senderDeviceId: env.senderDeviceId,
      ciphertextBase64: env.ciphertextBase64,
    });
    if (result === "missing_key") {
      // Held on the server until the sender's key arrives — but not forever.
      const now = this.clock();
      const attempt = await this.deps.attemptStore.recordAttempt(env.id, "missing_key", "missing_key", now);
      if (now - attempt.firstAttemptAt < GROUP_MISSING_KEY_MAX_HOLD_MS) return;
      this.deps.logFailure?.({ envelopeId: env.id, errorClass: "permanent", errorName: "missing_key" });
      await this.deps.attemptStore.clear(env.id);
      await this.deps.messagesApi.ack(env.id);
      return;
    }
    if (result === "failed") {
      await this.deps.attemptStore.clear(env.id);
      await this.deps.messagesApi.ack(env.id);
      return;
    }
    await this.deps.attemptStore.clear(env.id);
    // Group messages are stored with conversation_id = group id; the foreign key needs a parent
    // row. Use the group's anchor (peer_user_id "group:<id>"), never a row keyed by the sender —
    // that collided with UNIQUE(peer_user_id) when the sender also had a 1:1 chat.
    await this.deps.conversationStore.ensureGroupAnchor?.(groupId);
    const conversation: Conversation = {
      id: groupId,
      peerUserId: env.senderUserId,
      peerUsername: env.senderUserId.slice(0, 8),
      peerDeviceId: env.senderDeviceId,
      lastMessagePreview: result.text.slice(0, 80),
      lastMessageAt: this.clock(),
      unreadCount: 0,
    };
    await this.dispatchPlaintext(env, conversation, result.text, { channel: "group" });
  }

  private async findConversationForSender(
    senderDeviceId: string,
    senderUserId?: string,
  ): Promise<Conversation | null> {
    const all = await this.deps.conversationStore.listAll();
    const byDevice = all.find((c) => c.peerDeviceId === senderDeviceId);
    if (byDevice) return byDevice;
    // Multi-device: same peer user, different device — attach to existing conversation.
    if (senderUserId) {
      const byUser = all.find((c) => c.peerUserId === senderUserId);
      if (byUser) {
        const updated = { ...byUser, peerDeviceId: senderDeviceId };
        await this.deps.conversationStore.upsert(updated);
        return updated;
      }
    }
    return null;
  }

  private async maybeSendSessionReset(
    peerDeviceId: string,
    now: number,
  ): Promise<void> {
    if (
      !this.deps.sessionResetCooldown.canSend(
        peerDeviceId,
        now,
        SESSION_RESET_CLIENT_COOLDOWN_MS,
      )
    ) {
      return;
    }
    try {
      await this.deps.sessionResetApi.request(peerDeviceId);
      this.deps.sessionResetCooldown.markSent(peerDeviceId, now);
    } catch (e) {
      if (__DEV__) {
        console.warn(
          "[InboundEnvelopeProcessor] session reset request failed",
          e instanceof Error ? e.message : e,
        );
      }
    }
  }
}
