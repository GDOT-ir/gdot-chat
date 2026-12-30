import type { IBlockedSenderStore } from "@/lib/db/blocked-sender-store";
import type { IEnvelopeAttemptStore } from "@/lib/db/envelope-attempt-store";
import type { IEnvelopeQuarantineStore } from "@/lib/db/envelope-quarantine-store";
import type { IGroupReceiptStore } from "@/lib/db/group-receipt-store";
import type { IGroupStore } from "@/lib/db/group-store";
import type { IOutboxStore } from "@/lib/db/outbox-store";
import type { IOwnSyncStore } from "@/lib/db/own-sync-store";
import type { IPendingReceiptStore } from "@/lib/db/pending-receipt-store";
import type { ISessionStore } from "@/lib/db/session-store";
import type { Conversation } from "@/lib/db/types";
import type { MessageChangeBus } from "@/lib/chat/message-change-bus";
import type { KtGossip } from "@/lib/identity/kt-verifier";
import type { IMediaBlobCache } from "@/lib/media/media-blob-cache";
import type { SendMediaInput } from "@/lib/media/media-transfer";
import type { SessionResetApi } from "@/lib/api/session-reset-api";
import type { MediaPayload } from "@/lib/protocol/payload";
import type {
  ControlPlaintextContext,
  GroupSenderKeyService,
} from "@/lib/session/group-sender-key-service";
import type { GroupSyncService } from "@/lib/session/group-sync-service";
import type { Clock } from "@/lib/session/inbound/constants";
import type { IPendingOutgoingSendStore } from "@/lib/session/send-retry";

export type SyncErrorHandler = (message: string) => void;

/** What the chat screens hand over to send one attachment (1:1 and groups alike). */
export type OutgoingMediaInput = Omit<SendMediaInput, "conversationId" | "groupId">;
export type ReactionAppliedHandler = (conversationId: string) => void;
export type { MessageChangeListener } from "@/lib/chat/message-change-bus";

/** A text send that is already stored locally (bubble visible); `delivered` settles after upload. */
export type QueuedOutgoingSend = {
  localMessageId: string;
  clientMessageId: string;
  delivered: Promise<void>;
};

export type PreparedOutgoingText = {
  conversationId: string;
  text: string;
  id: string;
  clientId: string;
  createdAt: number;
  ttlSec: number;
};

export type FanOutDevice = { userId: string; deviceId: string };

/** A per-device refusal: the device is gone server-side (404/410) or not verified (gate). */
export function isSkippableDeviceError(e: unknown): boolean {
  if (e instanceof Error && e.name === "UnverifiedDeviceError") return true;
  const status = (e as { status?: unknown } | null)?.status;
  return e instanceof Error && e.name === "ApiError" && (status === 404 || status === 410);
}

/**
 * Step 9: devices that may receive ciphertext come only from the verified, MIK-pinned device list
 * (PeerDirectory.sendableDevices) — the same source for contacts and for our own other devices.
 */
export type SyncServiceDeviceDirectory = {
  sendableDevices: (userId: string) => Promise<{ deviceId: string }[]>;
};

export type SyncServiceInboundDeps = {
  quarantineStore: IEnvelopeQuarantineStore;
  blockedSenderStore?: IBlockedSenderStore | null;
  attemptStore: IEnvelopeAttemptStore;
  sessionResetApi: SessionResetApi;
  sessionStore: ISessionStore;
  outboxStore: IOutboxStore;
  /** Durable E2EE delivery-receipt retry queue (SQLCipher). */
  pendingReceiptStore?: IPendingReceiptStore;
  /** Durable outgoing text send retry queue. */
  pendingOutgoingSendStore?: IPendingOutgoingSendStore;
  clock?: Clock;
  resolveUsername?: (userId: string) => Promise<string | null>;
  /** When set, encryptAndPost fans out to all peer + own other devices. */
  deviceDirectory?: SyncServiceDeviceDirectory;
  mediaBlobCache?: IMediaBlobCache;
  /** Re-upload encrypted blob after session reset when server attachment is gone. */
  reuploadMediaBlob?: (params: {
    conversation: Conversation;
    clientMessageId: string;
    descriptor: MediaPayload;
    ciphertext: Uint8Array;
  }) => Promise<MediaPayload>;
  /** Check whether a server attachment still exists (for media resend). */
  attachmentExists?: (attachmentId: string) => Promise<boolean>;
  decryptGroupCiphertext?: (args: {
    groupId: string;
    senderUserId: string;
    senderDeviceId: string;
    ciphertextBase64: string;
  }) => Promise<{ text: string } | "missing_key" | "failed">;
  ingestSenderKeyDistribution?: (
    plaintext: string,
    ctx: ControlPlaintextContext,
  ) => Promise<boolean>;
  /** Step 8: own-device control (USK transfer after a linked device becomes active). */
  ingestOwnDeviceControl?: (
    plaintext: string,
    ctx: ControlPlaintextContext,
  ) => Promise<boolean>;
  ingestProfileControl?: (
    plaintext: string,
    ctx: ControlPlaintextContext,
  ) => Promise<boolean>;
  onSenderBlocked?: (userId: string) => Promise<void>;
  onSenderUnblocked?: (userId: string) => Promise<void>;
  onMessageRequestAccepted?: (userId: string) => Promise<void>;
  /** R3-2: a message request was rejected or expired (sender may lose profile access). */
  onMessageRequestRejected?: (userId: string) => Promise<void>;
  onSyncConnected?: () => void | Promise<void>;
  hasCachedPeerProfile?: (userId: string) => Promise<boolean>;
  ingestStrangerProfileRevocation?: (
    plaintext: string,
    ctx: { senderUserId?: string; senderDeviceId: string },
  ) => Promise<boolean>;
  groupSenderKeyService?: GroupSenderKeyService | null;
  /** Server-truth group membership sync (BUG-01). */
  groupSyncService?: GroupSyncService | null;
  groupStore?: IGroupStore | null;
  groupReceiptStore?: IGroupReceiptStore | null;
  /** Key-transparency gossip (optional). */
  ktGossip?: KtGossip | null;
  /** Step 11: throws (SendBlockedError) when this phone may not send — checked by every user send. */
  sendGuard?: (() => void) | null;
  /** Phase 3 round 1: own-device sync state (read marks, read-notice outbox, parked notices). */
  ownSyncStore?: IOwnSyncStore;
  /** Delay before read notices go to our other devices (default: random up to 30 s). */
  readSyncDelayMs?: () => number;
  /** Timers for the read-notice delay (tests pass fakes). */
  readSyncTimers?: { set: (fn: () => void, ms: number) => unknown; clear: (handle: unknown) => void };
  /** Message-change events (live chat updates). */
  messageChanges?: MessageChangeBus;
  /** N4-14: whether 1:1 read receipts are enabled (default true). */
  readReceiptsEnabled?: () => boolean;
  /** FEAT-26 follow-up: called after decrypting & storing a new user-visible incoming message. */
  onIncomingMessage?: (target: { kind: "conversation" | "group"; id: string }) => void | Promise<void>;
  /** FEAT-26 follow-up: called when a conversation (1:1 or group) is marked read. */
  onConversationRead?: (conversationId: string) => void | Promise<void>;
};
