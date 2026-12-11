import type { KtGossip } from "@/lib/identity/kt-verifier";
import type { MessagesApi } from "@/lib/api/messages-api";
import type { MessageEnvelopeDto } from "@/lib/api/api-types";
import type { SessionResetApi } from "@/lib/api/session-reset-api";
import { base64ToBytes, bytesToText, textToBytes } from "@/lib/crypto/encoding";
import { randomUUID } from "@/lib/crypto/random-id";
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
import {
  expiryOf,
  parseSignalPlaintext,
  serializeReceiptPayload,
  type GroupControlPayload,
  type ReactionOp,
  type ReceiptPayload,
} from "@/lib/protocol/payload";
import type { IGroupStore } from "@/lib/db/group-store";
import type { IGroupReceiptStore } from "@/lib/db/group-receipt-store";
import { useMediaStore } from "@/stores/media-store";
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
import { isInvalidStructuredPayload } from "./structured-payload";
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
};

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

  async acceptMessageRequest(quarantineId: string): Promise<void> {
    const all = await this.deps.quarantineStore.listPendingMessageRequests();
    const row = all.find((r) => r.id === quarantineId);
    if (!row) throw new Error("Message request not found");
    if (!row.senderUserId) throw new Error("Message request missing sender user");

    let username = row.senderUsername ?? null;
    if (!username && this.deps.resolveUsername) {
      username = await this.deps.resolveUsername(row.senderUserId);
    }
    username = username ?? "unknown";

    const existing = await this.deps.conversationStore.getByPeer(row.senderUserId);
    const conversation: Conversation =
      existing ??
      ({
        id: randomUUID(),
        peerUserId: row.senderUserId,
        peerUsername: username,
        peerDeviceId: row.senderDeviceId,
        lastMessagePreview: "",
        lastMessageAt: 0,
        unreadCount: 0,
      } satisfies Conversation);

    if (!existing) {
      await this.deps.conversationStore.upsert(conversation);
    }

    const now = this.clock();
    await this.deps.quarantineStore.updateStatus(row.id, "accepted", now);

    // Re-process locally (already acked on server).
    await this.decryptQuarantined(row, conversation);
  }

  async rejectMessageRequest(quarantineId: string): Promise<void> {
    const all = await this.deps.quarantineStore.listPendingMessageRequests();
    const row = all.find((r) => r.id === quarantineId);
    if (!row) return;
    await this.deps.quarantineStore.updateStatus(
      row.id,
      "rejected",
      this.clock(),
    );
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

    if (env.groupId && env.messageType === 4) {
      await this.processGroupEnvelope(env);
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
        await this.processGroupPeerDirectEnvelope(env);
        return;
      }
      await this.quarantineMessageRequest(env);
      await this.deps.messagesApi.ack(env.id);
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
  ): Promise<void> {
    const now = this.clock();
    let username: string | undefined;
    if (env.senderUserId && this.deps.resolveUsername) {
      username =
        (await this.deps.resolveUsername(env.senderUserId)) ?? undefined;
    }
    let ciphertext: Uint8Array;
    try {
      ciphertext = base64ToBytes(env.ciphertextBase64);
    } catch {
      ciphertext = new Uint8Array(0);
    }
    await this.deps.quarantineStore.upsertPending({
      serverEnvelopeId: env.id,
      senderDeviceId: env.senderDeviceId,
      senderUserId: env.senderUserId || undefined,
      senderUsername: username,
      kind: "message_request",
      messageType: env.messageType,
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
    if (senderUserId && this.deps.ingestOwnDeviceControl && this.deps.ingestSenderKeyDistribution) {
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
  private async processGroupPeerDirectEnvelope(env: MessageEnvelopeDto): Promise<void> {
    const conversation: Conversation = {
      id: `group-peer:${env.senderUserId}`,
      peerUserId: env.senderUserId,
      peerUsername: env.senderUserId.slice(0, 8),
      peerDeviceId: env.senderDeviceId,
      lastMessagePreview: "",
      lastMessageAt: 0,
      unreadCount: 0,
    };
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
    let plaintext: string;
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
    if (await this.deps.ingestSenderKeyDistribution!(plaintext, ctx)) {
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
      await this.insertPlaceholder(conversation, env);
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
      });
      if (disappearing && ttlSec > 0) {
        const row = await this.deps.messageStore.getByServerEnvelopeId(env.id);
        if (row && row.direction === "incoming") {
          await disappearing.trackIncoming({ id: row.id, conversationId: row.conversationId, isGroup: isGroupChannel }, ttlSec, this.clock());
        }
      }
      if (!opts?.skipAck) await this.deps.messagesApi.ack(env.id);
      if (useMediaStore.getState().autoDownloadPolicy !== "never") {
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
    await this.deps.conversationStore.upsert({
      ...conversation,
      lastMessagePreview: text.slice(0, 120),
      lastMessageAt: msg.createdAt,
      unreadCount: conversation.unreadCount + 1,
    });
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
      if (
        local &&
        local.direction === "outgoing" &&
        (kind === "delivered" || kind === "read") &&
        local.status !== "delivered"
      ) {
        await this.deps.messageStore.updateStatus(local.id, "delivered");
        this.deps.onMessageDelivered?.(conversation.id, local.id);
      }
      if (outbox && kind === "delivered") {
        await outbox.markReceipted(clientMessageId, now);
      }
    }
    if (outbox) {
      await outbox.purgeReceipted();
    }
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
