import type { IBlockedSenderStore } from "@/lib/db/blocked-sender-store";
import type { KtGossip } from "@/lib/identity/kt-verifier";
import type { MessagesApi } from "@/lib/api/messages-api";
import type { SessionResetApi } from "@/lib/api/session-reset-api";
import type { SignalService } from "@/lib/crypto/signal-service";
import type { IConversationStore } from "@/lib/db/conversation-store";
import type { IEnvelopeAttemptStore } from "@/lib/db/envelope-attempt-store";
import type { IEnvelopeQuarantineStore } from "@/lib/db/envelope-quarantine-store";
import type { IMessageStore } from "@/lib/db/message-store";
import type { IOutboxStore } from "@/lib/db/outbox-store";
import type { IReactionStore } from "@/lib/db/reaction-store";
import type { Conversation } from "@/lib/db/types";
import type { MediaTransferService } from "@/lib/media/media-transfer";
import type { DisappearingService } from "@/lib/session/disappearing/disappearing-service";
import type { SealedSenderService } from "@/lib/session/sealed-sender-service";
import type { GroupControlPayload } from "@/lib/protocol/payload";
import type { IGroupStore } from "@/lib/db/group-store";
import type { IGroupReceiptStore } from "@/lib/db/group-receipt-store";
import type { IOwnSyncStore } from "@/lib/db/own-sync-store";
import type { ControlPlaintextContext } from "@/lib/session/group-sender-key-service";
import type { ReceiptRetryService } from "@/lib/session/receipt-retry";

import type { Clock } from "./constants";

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
  /** Encrypted profile photo / shared display name control message (gdot.profile.v1). */
  ingestProfileControl?: (
    plaintext: string,
    ctx: { senderUserId?: string; senderDeviceId: string; channel: "direct" | "group"; groupId?: string },
  ) => Promise<boolean>;
  onSenderBlocked?: (userId: string) => Promise<void>;
  onSenderUnblocked?: (userId: string) => Promise<void>;
  onMessageRequestAccepted?: (userId: string) => Promise<void>;
  /** R3-2: a message request was rejected or expired (sender may lose profile access). */
  onMessageRequestRejected?: (userId: string) => Promise<void>;
  hasCachedPeerProfile?: (userId: string) => Promise<boolean>;
  ingestStrangerProfileRevocation?: (
    plaintext: string,
    ctx: { senderUserId?: string; senderDeviceId: string },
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
  /** FEAT-26 follow-up: called after a new user-visible incoming text/media message is decrypted & stored. */
  onIncomingMessage?: (target: { kind: "conversation" | "group"; id: string }) => void | Promise<void>;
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

/**
 * Live runtime view passed to inbound stage modules.
 * deps is exposed as a getter on the facade so tests that mutate processor.deps
 * (e.g. toggling isDbReady or signalService.getIdentityTrust) keep working identically.
 */
export interface InboundRuntime {
  readonly clock: Clock;
  readonly deps: InboundProcessorDeps;
}
