import type { MessagesApi } from "@/lib/api/messages-api";
import type { SessionResetApi } from "@/lib/api/session-reset-api";
import type { SignalRClient } from "@/lib/api/signalr-client";
import {
  ENABLE_SIGNALR,
  SYNC_POLL_INTERVAL_MS,
  SYNC_PULL_DEBOUNCE_MS,
} from "@/lib/config";
import { runAfterInteractions } from "@/lib/session/after-interactions";
import type { DeferredHandle } from "@/lib/session/deferred-handle";
import { decideSyncTransport } from "@/lib/session/sync-transport-policy";
import type { SignalService } from "@/lib/crypto/signal-service";
import { randomUUID } from "@/lib/crypto/random-id";
import {
  protocolAddressId,
  sessionStoreKey,
} from "@/lib/crypto/signal-address";
import type { IConversationStore } from "@/lib/db/conversation-store";
import { MemorySessionResetCooldownStore } from "@/lib/db/envelope-attempt-store";
import type { IEnvelopeAttemptStore } from "@/lib/db/envelope-attempt-store";
import type { BlockedSender, IBlockedSenderStore } from "@/lib/db/blocked-sender-store";
import type { IEnvelopeQuarantineStore } from "@/lib/db/envelope-quarantine-store";
import type { IIdentityStore } from "@/lib/db/identity-store";
import type { IMessageStore } from "@/lib/db/message-store";
import type { IOutboxStore, OutboxEntry } from "@/lib/db/outbox-store";
import type { IPendingReceiptStore } from "@/lib/db/pending-receipt-store";
import { MemoryOwnSyncStore, type IOwnSyncStore } from "@/lib/db/own-sync-store";
import { ownCopyKind, serializeSentTranscript, type ReadSyncItem } from "@/lib/protocol/own-sync";
import { ReadSyncService } from "@/lib/session/own-sync/read-sync-service";
import { ReceiptRetryService } from "@/lib/session/receipt-retry";
import {
  SendRetryService,
  type IPendingOutgoingSendStore,
} from "@/lib/session/send-retry";
import type { IMediaBlobCache } from "@/lib/media/media-blob-cache";
import type { IReactionStore } from "@/lib/db/reaction-store";
import type { ISessionStore } from "@/lib/db/session-store";
import type { Conversation, LocalMessage } from "@/lib/db/types";
import type { MediaTransferService, SendMediaInput } from "@/lib/media/media-transfer";
import {
  parseSignalPlaintext,
  serializeMediaPayload,
  serializeReactionPayload,
  serializeReceiptPayload,
  serializeTextPayload,
  withExpiry,
  type KtGossipHead,
  type MediaPayload,
  type ReactionOp,
} from "@/lib/protocol/payload";
import type { KtGossip } from "@/lib/identity/kt-verifier";
import { assertMessageTextWithinLimit } from "@/lib/protocol/message-limits";
import { isOfflineToken, type AuthStore } from "@/lib/session/auth-store";
import { appLockStore } from "@/lib/session/app-lock-store";
import { isQuietDbCancel } from "@/lib/db/db-errors";
import { InboundEnvelopeProcessor } from "@/lib/session/inbound/inbound-envelope-processor";
import {
  MessageChangeBus,
  withMessageChangeNotifications,
  type MessageChangeListener,
} from "@/lib/chat/message-change-bus";
import { markSendNotQueued } from "@/lib/session/send-errors";
import type {
  ControlPlaintextContext,
  GroupSenderKeyService,
} from "@/lib/session/group-sender-key-service";
import type { GroupSyncService } from "@/lib/session/group-sync-service";
import type { DisappearingService } from "@/lib/session/disappearing/disappearing-service";
import type { SealedSenderService } from "@/lib/session/sealed-sender-service";
import type { IGroupStore } from "@/lib/db/group-store";
import type { IGroupReceiptStore } from "@/lib/db/group-receipt-store";
import { systemClock, type Clock } from "@/lib/session/inbound/constants";
import {
  OUTBOX_MAX_PER_CONVERSATION,
  OUTBOX_MAX_RESENDS,
  OUTBOX_TTL_MS,
} from "@/lib/session/outbox-constants";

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

type PreparedOutgoingText = {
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
  groupSenderKeyService?: GroupSenderKeyService | null;
  /** Server-truth group membership sync (BUG-01). */
  groupSyncService?: GroupSyncService | null;
  groupStore?: IGroupStore | null;
  groupReceiptStore?: IGroupReceiptStore | null;
  /**
   * Key-transparency gossip (Phase 1 step 5; optional, not wired in the app yet):
   * our last signed tree head rides in outgoing 1:1 and group text payloads, incoming heads are
   * checked by the KtVerifier. Absent → payloads are byte-identical to before.
   */
  ktGossip?: KtGossip | null;
  /** Step 11: throws (SendBlockedError) when this phone may not send — checked by every user send. */
  sendGuard?: (() => void) | null;
  /**
   * Phase 3 round 1: own-device sync state (read marks, read-notice outbox, parked notices).
   * The app passes the SQLCipher store; without one an in-memory store is used.
   */
  ownSyncStore?: IOwnSyncStore;
  /** Delay before read notices go to our other devices (default: random up to 30 s). */
  readSyncDelayMs?: () => number;
  /** Timers for the read-notice delay (tests pass fakes). */
  readSyncTimers?: { set: (fn: () => void, ms: number) => unknown; clear: (handle: unknown) => void };
  /**
   * Message-change events (live chat updates). The app passes the bus its notifying stores use;
   * without one SyncService makes its own. Either way the message store SyncService writes
   * through emits on it.
   */
  messageChanges?: MessageChangeBus;
  /** N4-14: whether 1:1 read receipts are enabled (default true). */
  readReceiptsEnabled?: () => boolean;
};

export class SyncService {
  readonly instanceId = randomUUID();
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private started = false;
  private onError: SyncErrorHandler | null = null;
  private onReactionApplied: ReactionAppliedHandler | null = null;
  private pullChain: Promise<void> = Promise.resolve();
  private sendChain: Promise<void> = Promise.resolve();
  /** Local inserts of user sends, in tap order (fast, DB only; network runs on sendChain). */
  private insertChain: Promise<void> = Promise.resolve();
  private startInFlight: Promise<void> | null = null;
  /** Non-urgent post-unlock work (pre-key top-up, media resume) waiting for the UI to settle. */
  private deferredStartup: DeferredHandle | null = null;
  /** The deferred startup work while it runs (stop() waits for it). */
  private deferredStartupRun: Promise<void> | null = null;
  private releaseDeferredStartup: (() => void) | null = null;
  /** User-initiated 1:1 sends on the wire. Background sends (receipts) never count. */
  private outboundInFlight = 0;
  /** Receipt sends in flight (fire-and-forget); see {@link whenReceiptsFlushed}. */
  private readonly backgroundSends = new Set<Promise<unknown>>();
  /** A pull was asked for (or aborted) while a user send ran: run it as soon as the send ends. */
  private pullDeferred = false;
  /** Set by stop(), cleared by start(): a send finishing after stop() must not start a pull. */
  private stopped = false;
  private readonly messageChanges: MessageChangeBus;
  private readonly messageRequestListeners = new Set<() => void>();
  private signalRConnected = false;
  private appInForeground = true;
  private pullDebounceTimer: ReturnType<typeof setTimeout> | null = null;
  private applyingTransport = false;
  private transientBackoffUntil = 0;
  private readonly inbound: InboundEnvelopeProcessor;
  private readonly sessionStore: ISessionStore;
  private readonly clock: Clock;
  private readonly sessionResetCooldown = new MemorySessionResetCooldownStore();
  private readonly outboxStore: IOutboxStore;
  private readonly receiptRetry: ReceiptRetryService | null;
  private readonly sendRetry: SendRetryService | null;
  private readonly deviceDirectory: SyncServiceDeviceDirectory | null;
  private readonly mediaBlobCache: IMediaBlobCache | null;
  private readonly reuploadMediaBlob:
    | SyncServiceInboundDeps["reuploadMediaBlob"]
    | null;
  private readonly attachmentExists:
    | SyncServiceInboundDeps["attachmentExists"]
    | null;
  private groupSenderKeyService: GroupSenderKeyService | null;
  private groupSyncService: GroupSyncService | null;
  private readonly groupStore: IGroupStore | null;
  private readonly groupReceiptStore: IGroupReceiptStore | null;
  private readonly ktGossip: KtGossip | null;
  private readonly sendGuard: () => void;
  private readonly ownSyncStore: IOwnSyncStore;
  private readonly readSync: ReadSyncService;
  private readonly readReceiptsEnabled: () => boolean;
  private readonly sentDirectReadReceipts = new Set<string>();

  constructor(
    private readonly messagesApi: MessagesApi,
    private readonly signalr: SignalRClient,
    private readonly signalService: SignalService,
    private readonly messageStore: IMessageStore,
    private readonly conversationStore: IConversationStore,
    private readonly identityStore: IIdentityStore,
    private readonly authStore: AuthStore,
    private readonly reactionStore: IReactionStore,
    private mediaTransfer: MediaTransferService | null = null,
    inboundDeps?: SyncServiceInboundDeps,
  ) {
    if (!inboundDeps) {
      throw new Error("SyncService requires inboundDeps (quarantine/attempt/sessionReset)");
    }
    this.messageChanges = inboundDeps.messageChanges ?? new MessageChangeBus();
    // Every message write made through SyncService (and the inbound processor) emits a change.
    messageStore = withMessageChangeNotifications(messageStore, this.messageChanges);
    this.messageStore = messageStore;
    this.sessionStore = inboundDeps.sessionStore;
    this.outboxStore = inboundDeps.outboxStore;
    this.deviceDirectory = inboundDeps.deviceDirectory ?? null;
    this.mediaBlobCache = inboundDeps.mediaBlobCache ?? null;
    this.reuploadMediaBlob = inboundDeps.reuploadMediaBlob ?? null;
    this.attachmentExists = inboundDeps.attachmentExists ?? null;
    this.groupSenderKeyService = inboundDeps.groupSenderKeyService ?? null;
    this.groupSyncService = inboundDeps.groupSyncService ?? null;
    this.groupStore = inboundDeps.groupStore ?? null;
    this.groupReceiptStore = inboundDeps.groupReceiptStore ?? null;
    this.ktGossip = inboundDeps.ktGossip ?? null;
    this.sendGuard = inboundDeps.sendGuard ?? (() => undefined);
    this.readReceiptsEnabled = inboundDeps.readReceiptsEnabled ?? (() => true);
    this.clock = inboundDeps.clock ?? systemClock;
    {
      const mem = messageStore as unknown as { messages?: Map<string, LocalMessage> };
      this.ownSyncStore =
        inboundDeps.ownSyncStore ??
        new MemoryOwnSyncStore(mem.messages instanceof Map ? () => mem.messages!.values() : undefined);
    }
    this.readSync = new ReadSyncService({
      store: this.ownSyncStore,
      sendToOwnDevices: (plaintext) => this.postToOwnDevices(plaintext),
      clock: this.clock,
      ...(inboundDeps.readSyncDelayMs ? { delayMs: inboundDeps.readSyncDelayMs } : {}),
      ...(inboundDeps.readSyncTimers
        ? { setTimer: inboundDeps.readSyncTimers.set, clearTimer: inboundDeps.readSyncTimers.clear }
        : {}),
    });
    this.receiptRetry = inboundDeps.pendingReceiptStore
      ? new ReceiptRetryService({
          store: inboundDeps.pendingReceiptStore,
          // Receipts are background traffic: they never block or defer inbox pulls.
          sendEncrypted: (conversation, plaintext) =>
            this.encryptAndPost(conversation, plaintext, { background: true }).then(() => undefined),
          getConversation: (id) => this.conversationStore.getById(id),
          clock: this.clock,
        })
      : null;
    this.sendRetry = inboundDeps.pendingOutgoingSendStore
      ? new SendRetryService({
          store: inboundDeps.pendingOutgoingSendStore,
          getConversation: async (id) => {
            const c = await this.conversationStore.getById(id);
            if (c) return c;
            const g = await this.groupStore?.getGroup(id);
            if (!g) return null;
            return {
              id: g.id,
              peerUserId: g.createdByUserId,
              peerUsername: `group:${g.id.slice(0, 8)}`,
              peerDeviceId: "group",
              lastMessagePreview: g.lastMessagePreview,
              lastMessageAt: g.lastMessageAt,
              unreadCount: g.unreadCount,
            };
          },
          deliver: async ({ conversation, localMessageId, clientMessageId, plaintext }) => {
            if (this.groupStore && (await this.groupStore.getGroup(conversation.id))) {
              if (!this.groupSenderKeyService) throw new Error("Group crypto not ready");
              const result = await this.groupSenderKeyService.encryptAndSendGroupText(
                conversation.id,
                await this.stampForMessage(localMessageId, this.groupTextPlaintext(plaintext, clientMessageId)),
              );
              const envelopeId = result.envelopeIds[0] ?? clientMessageId;
              await this.messageStore.updateServerEnvelopeId(localMessageId, envelopeId);
              await this.groupStore?.touchPreview(conversation.id, plaintext.slice(0, 120), this.clock());
              await this.outboxStore.upsertPending({
                clientMessageId,
                localMessageId,
                conversationId: conversation.id,
                peerUserId: "group",
                peerDeviceId: "group",
                plaintext,
                payloadKind: "text",
                groupId: conversation.id,
                createdAt: this.clock(),
                expiresAt: this.clock() + OUTBOX_TTL_MS,
              });
              return;
            }
            const result = await this.encryptAndPost(
              conversation,
              await this.stampForMessage(localMessageId, this.textPlaintext(plaintext, clientMessageId)),
            );
            await this.messageStore.updateServerEnvelopeId(localMessageId, result.envelopeId);
            await this.conversationStore.upsert({
              ...conversation,
              lastMessagePreview: plaintext.slice(0, 120),
              lastMessageAt: this.clock(),
            });
            await this.outboxStore.upsertPending({
              clientMessageId,
              localMessageId,
              conversationId: conversation.id,
              peerUserId: conversation.peerUserId,
              peerDeviceId: conversation.peerDeviceId,
              plaintext,
              payloadKind: "text",
              createdAt: this.clock(),
              expiresAt: this.clock() + OUTBOX_TTL_MS,
            });
          },
          onDelivered: async (localMessageId) => {
            await this.messageStore.updateStatus(localMessageId, "sent");
          },
          onGiveUp: async (localMessageId) => {
            await this.messageStore.updateStatus(localMessageId, "failed");
          },
          clock: this.clock,
        })
      : null;
    this.inbound = new InboundEnvelopeProcessor({
      messagesApi,
      signalService,
      messageStore,
      conversationStore,
      reactionStore,
      quarantineStore: inboundDeps.quarantineStore,
      blockedSenderStore: inboundDeps.blockedSenderStore ?? null,
      onMessageRequestsChanged: () => this.emitMessageRequestsChanged(),
      attemptStore: inboundDeps.attemptStore,
      sessionResetApi: inboundDeps.sessionResetApi,
      sessionResetCooldown: this.sessionResetCooldown,
      mediaTransfer,
      outboxStore: this.outboxStore,
      sendEncrypted: (conversation, plaintext) =>
        this.encryptAndPost(conversation, plaintext, { background: true }).then(() => undefined),
      receiptRetry: this.receiptRetry,
      isDbReady: () => appLockStore.isUnlocked,
      clock: this.clock,
      resolveUsername: inboundDeps.resolveUsername,
      decryptGroupCiphertext: (args) =>
        inboundDeps.decryptGroupCiphertext
          ? inboundDeps.decryptGroupCiphertext(args)
          : this.groupSenderKeyService
            ? this.groupSenderKeyService.tryDecryptGroupCiphertext(args)
            : Promise.resolve("failed" as const),
      ingestSenderKeyDistribution: (plaintext, ctx) =>
        inboundDeps.ingestSenderKeyDistribution
          ? inboundDeps.ingestSenderKeyDistribution(plaintext, ctx)
          : this.groupSenderKeyService
            ? this.groupSenderKeyService.ingestControlPlaintext(plaintext, ctx)
            : Promise.resolve(false),
      ingestOwnDeviceControl: inboundDeps.ingestOwnDeviceControl,
      groupStore: this.groupStore,
      groupReceiptStore: this.groupReceiptStore,
      ktGossip: this.ktGossip,
      applyGroupControl: (args) =>
        this.groupSenderKeyService
          ? this.groupSenderKeyService.applyVerifiedGroupControl(args)
          : Promise.resolve(),
      localUserId: () => this.authStore.getUserId(),
      localDeviceId: async () => (await this.identityStore.getLocalIdentity())?.deviceId ?? null,
      ownSyncStore: this.ownSyncStore,
      onReadStateChanged: (ids) => {
        for (const id of ids) this.messageChanges.emit(id);
      },
      resolvePeerDeviceId: async (userId) => {
        if (!this.deviceDirectory) return null;
        try {
          return (await this.deviceDirectory.sendableDevices(userId))[0]?.deviceId ?? null;
        } catch {
          return null;
        }
      },
      logFailure: ({ envelopeId, errorClass, errorName }) => {
        if (__DEV__) {
          console.warn(
            "[SyncService] inbound failure",
            envelopeId,
            errorClass,
            errorName,
          );
        }
        if (errorClass === "transient") {
          this.onError?.("Waiting to retry an undecryptable message…");
        } else if (errorClass === "needs_user") {
          this.onError?.(
            "A message is held until you accept this contact's new safety number.",
          );
        } else if (errorClass === "message_request") {
          this.onError?.("New message request received.");
        }
      },
      onReactionApplied: (conversationId) => {
        this.onReactionApplied?.(conversationId);
      },
    });
  }

  private disappearing: DisappearingService | null = null;

  /** Phase 2 round 6: disappearing messages (stamping, tracking, timer messages, sweeps). */
  private sealedSender: SealedSenderService | null = null;

  setSealedSender(svc: SealedSenderService | null): void {
    this.sealedSender = svc;
    this.inbound.setSealedSender(svc);
  }

  private async withDeliveryKey(plaintext: string): Promise<string> {
    if (!this.sealedSender?.isConfigured() || !plaintext.startsWith("{")) return plaintext;
    try {
      const obj = JSON.parse(plaintext) as Record<string, unknown>;
      if (obj && obj.v === 1 && !obj.dk) {
        obj.dk = await this.sealedSender.getOwnDeliveryKeyBase64();
        return JSON.stringify(obj);
      }
    } catch {}
    return plaintext;
  }

  setDisappearing(svc: DisappearingService | null): void {
    this.disappearing = svc;
    this.inbound.setDisappearing(svc);
  }

  /** Stamp the timer a message was first sent with (resends keep it). */
  private async stampForMessage(localMessageId: string, plaintext: string): Promise<string> {
    if (!this.disappearing) return plaintext;
    return withExpiry(plaintext, await this.disappearing.ttlOfMessage(localMessageId));
  }

  setMediaTransfer(mediaTransfer: MediaTransferService): void {
    this.mediaTransfer = mediaTransfer;
    this.inbound.setMediaTransfer(mediaTransfer);
  }

  setGroupSenderKeyService(svc: GroupSenderKeyService | null): void {
    this.groupSenderKeyService = svc;
  }

  setGroupSyncService(svc: GroupSyncService | null): void {
    this.groupSyncService = svc;
  }

  /**
   * SignalR GroupMembershipChanged → server-truth membership sync (handles
   * "created", which the legacy handler ignored). Falls back to the legacy
   * event-driven handler only when the API is unreachable.
   */
  async handleGroupMembershipChanged(payload: {
    groupId: string;
    change: string;
    actorUserId: string;
    subjectUserId?: string | null;
    at?: string | number;
  }): Promise<void> {
    if (this.groupSyncService) {
      try {
        await this.groupSyncService.handleMembershipEvent(payload);
        return;
      } catch (e) {
        if (isQuietDbCancel(e)) throw e;
        if (__DEV__) {
          console.warn(
            "[SyncService] group sync failed; using event fallback",
            e instanceof Error ? e.message : e,
          );
        }
      }
    }
    await this.groupSenderKeyService?.handleMembershipChanged(payload);
  }

  /** Server-truth sync of every group (start-up, group list load). */
  /**
   * Step 8 group parity: when this (linked) device becomes ACTIVE, share our sender key with
   * every member device and ask theirs for their current keys (same as a fresh start).
   */
  async catchUpAllGroups(): Promise<number> {
    const local = await this.identityStore.getLocalIdentity();
    if (!local || !this.groupSenderKeyService) return 0;
    this.groupSenderKeyService.setLocalIdentity(local.userId, local.deviceId);
    if (this.groupSyncService) {
      await this.groupSyncService.syncAll().catch(() => undefined);
    }
    let n = 0;
    for (const g of (await this.groupStore?.listGroups()) ?? []) {
      const active = (await this.groupStore?.listMembers(g.id, true)) ?? [];
      if (!active.some((m) => m.userId === local.userId)) continue;
      await this.groupSenderKeyService.catchUpForLinkedDevice(g.id).catch(() => undefined);
      n++;
    }
    return n;
  }

  /**
   * App open (start()). BUG-08: membership is still pulled from the server for every group, and
   * group messages still come from the inbox pull; only the sender-key part is incremental
   * (GroupSenderKeyService.catchUpMissing) instead of re-sending every key to every member device
   * on every open. Returns the groups looked at.
   */
  async catchUpGroupsOnOpen(): Promise<{ groupId: string; shared: number; requested: number }[]> {
    const local = await this.identityStore.getLocalIdentity();
    if (!local || !this.groupSenderKeyService) return [];
    this.groupSenderKeyService.setLocalIdentity(local.userId, local.deviceId);
    // BUG-01: pull server membership first so invited members have local rows.
    const joined = new Set<string>();
    if (this.groupSyncService) {
      try {
        for (const r of await this.groupSyncService.syncAll()) {
          if (r.joined) joined.add(r.groupId); // already distributed + requested
        }
      } catch (e) {
        if (__DEV__ && !isQuietDbCancel(e)) {
          console.warn(
            "[SyncService] start group sync failed",
            e instanceof Error ? e.message : e,
          );
        }
      }
    }
    // Apply what is already waiting in the inbox (keys, requests, messages) first, so the
    // catch-up below does not re-ask for keys that are sitting there.
    await this.pullPending().catch(() => undefined);
    const out: { groupId: string; shared: number; requested: number }[] = [];
    for (const g of (await this.groupStore?.listGroups()) ?? []) {
      if (joined.has(g.id)) continue;
      const active = (await this.groupStore?.listMembers(g.id, true)) ?? [];
      if (!active.some((m) => m.userId === local.userId)) continue;
      try {
        out.push({ groupId: g.id, ...(await this.groupSenderKeyService.catchUpMissing(g.id)) });
      } catch {
        // One group failing must not stop the others; the decrypt path still asks on demand.
      }
    }
    return out;
  }

  async syncGroups(): Promise<void> {
    await this.groupSyncService?.syncAll();
  }

  setErrorHandler(handler: SyncErrorHandler | null): void {
    this.onError = handler;
  }

  setReactionAppliedHandler(handler: ReactionAppliedHandler | null): void {
    this.onReactionApplied = handler;
  }

  /**
   * Live chat updates: called (synchronously, right after the write) whenever a message is
   * inserted, received, sent, its status / receipt / server id / attachment changes, or it is
   * deleted. `ids` names the chat(s), or is null when the chat of an updated row is unknown.
   * Multiple listeners are fine; returns the unsubscribe function.
   */
  onMessagesChanged(listener: MessageChangeListener): () => void {
    return this.messageChanges.subscribe(listener);
  }

  /** The bus behind {@link onMessagesChanged} (for stores created outside SyncService). */
  getMessageChangeBus(): MessageChangeBus {
    return this.messageChanges;
  }

  onMessageRequestsChanged(listener: () => void): () => void {
    this.messageRequestListeners.add(listener);
    return () => {
      this.messageRequestListeners.delete(listener);
    };
  }

  private emitMessageRequestsChanged(): void {
    for (const listener of [...this.messageRequestListeners]) {
      try {
        listener();
      } catch {
        // Ignore broken UI listeners.
      }
    }
  }

  /**
   * Resolves once no receipt is queued for sending and no background (receipt) send is on the
   * wire. Tests and orderly shutdown use it; the app itself never waits on receipts.
   */
  async whenReceiptsFlushed(): Promise<void> {
    for (let round = 0; round < 20; round++) {
      await this.receiptRetry?.whenIdle();
      if (this.backgroundSends.size === 0) return;
      await Promise.allSettled([...this.backgroundSends]);
    }
  }

  async start(): Promise<void> {
    if (this.started) return;
    if (this.startInFlight) return this.startInFlight;

    this.stopped = false;
    this.startInFlight = this.startInner().finally(() => {
      this.startInFlight = null;
    });
    return this.startInFlight;
  }

  private async startInner(): Promise<void> {
    if (this.started) return;
    this.started = true;

    const accessToken = await this.authStore.getAccessToken();
    if (!this.started || !appLockStore.isUnlocked) {
      this.started = false;
      return;
    }
    if (isOfflineToken(accessToken)) {
      await this.authStore.clearSessionExpired();
      this.started = false;
      return;
    }

    // Pre-key top-up (CPU-bound key generation) and resuming interrupted media are not needed for
    // the first frame: run them once the unlock transition settles, never ahead of SignalR / the
    // first inbox pull below. stop() / lock cancel them.
    this.scheduleDeferredStartup();

    this.signalr.setPreKeysLowHandler(() => {
      void this.signalService.replenishLocalPreKeysIfNeeded().catch((e) => {
        if (isQuietDbCancel(e)) return;
        console.warn(
          "[SyncService] PreKeysLow replenish failed",
          e instanceof Error ? e.message : e,
        );
      });
    });
    this.signalr.setGroupMembershipChangedHandler((payload) => {
      void this.handleGroupMembershipChanged(payload)
        .catch((e) => {
          if (isQuietDbCancel(e)) return;
          if (__DEV__) {
            console.warn(
              "[SyncService] group membership handler failed",
              e instanceof Error ? e.message : e,
            );
          }
        });
    });
    this.signalr.setSessionResetHandler((fromDeviceId) => {
      void this.handleSessionResetRequested(fromDeviceId);
    });
    void this.catchUpGroupsOnOpen().catch(() => undefined);
    this.signalr.setEnvelopeHandler(() => {
      this.schedulePullPending();
    });
    this.signalr.setConnectionHandler((connected) => {
      this.signalRConnected = connected;
      if (!this.started || !this.appInForeground) return;
      if (connected) {
        this.stopPolling();
        this.schedulePullPending();
        void this.receiptRetry?.flushDue();
        void this.sendRetry?.flushDue();
      } else {
        // Live push lost (or SignalR disabled path) — poll until reconnect.
        this.startPolling();
      }
    });

    await this.applyTransportPolicy({ syncIfConnected: true });
    // Round 6: on start / unlock, remove what expired while the app was closed or locked.
    void this.disappearing?.start().catch(() => undefined);
    // Phase 3 round 1: read notices still queued for our other devices.
    void this.readSync.start().catch(() => undefined);
    void this.ownSyncStore.prune(this.clock()).catch(() => undefined);
    // Always try one inbox pull on start (covers poll-only and SignalR race).
    void this.pullPending();
    void this.receiptRetry?.flushDue();
    void this.sendRetry?.flushDue();
  }

  /**
   * Resolves once the deferred post-unlock work has been scheduled, run and finished (or was
   * cancelled). The app never waits on it; tests and orderly shutdown do.
   */
  async whenStartupIdle(): Promise<void> {
    for (let round = 0; round < 20; round++) {
      if (!this.deferredStartup && !this.deferredStartupRun) return;
      if (this.deferredStartupRun) {
        await this.deferredStartupRun.catch(() => undefined);
      } else {
        await new Promise<void>((resolve) => setTimeout(resolve, 5));
      }
    }
  }

  private scheduleDeferredStartup(): void {
    this.cancelDeferredStartup();
    const run = new Promise<void>((resolve) => {
      this.releaseDeferredStartup = resolve;
    });
    this.deferredStartupRun = run;
    const finish = () => {
      if (this.deferredStartupRun !== run) return;
      this.deferredStartupRun = null;
      this.releaseDeferredStartup?.();
      this.releaseDeferredStartup = null;
    };
    const handle = runAfterInteractions(() => {
      if (this.deferredStartup === handle) this.deferredStartup = null;
      if (!this.started || this.stopped || !appLockStore.isUnlocked) {
        finish();
        return;
      }
      void this.runDeferredStartupWork().finally(finish);
    });
    this.deferredStartup = handle;
  }

  private async runDeferredStartupWork(): Promise<void> {
    const alive = () => this.started && !this.stopped && appLockStore.isUnlocked;
    try {
      await this.signalService.replenishLocalPreKeysIfNeeded();
    } catch (e) {
      if (!isQuietDbCancel(e) && alive()) {
        console.warn(
          "[SyncService] startup pre-key replenish failed",
          e instanceof Error ? e.message : e,
        );
      }
    }
    if (!alive()) return;
    try {
      await this.mediaTransfer?.resumeInterrupted();
    } catch (e) {
      if (!isQuietDbCancel(e) && __DEV__) {
        console.warn(
          "[SyncService] resumeInterrupted failed",
          e instanceof Error ? e.message : e,
        );
      }
    }
  }

  /** Drop deferred work that has not started; work already running keeps its own run promise. */
  private cancelDeferredStartup(): void {
    const handle = this.deferredStartup;
    this.deferredStartup = null;
    if (!handle) return;
    handle.cancel();
    this.deferredStartupRun = null;
    this.releaseDeferredStartup?.();
    this.releaseDeferredStartup = null;
  }

  async stop(): Promise<void> {
    this.started = false;
    this.stopped = true;
    this.cancelDeferredStartup();
    this.disappearing?.stop();
    this.readSync.stop();
    this.clearPullDebounce();
    this.stopPolling();
    this.signalr.setEnvelopeHandler(null);
    this.signalr.setConnectionHandler(null);
    this.signalr.setPreKeysLowHandler(null);
    this.signalr.setSessionResetHandler(null);
    this.signalr.setGroupMembershipChangedHandler(null);
    this.signalRConnected = false;
    try {
      await this.messagesApi.abortBackground();
    } catch {
      /* ignore */
    }
    await this.signalr.disconnect();
    // Let in-flight start/pull settle (they gate on started / isUnlocked / DB_LOCKED).
    if (this.startInFlight) {
      await this.startInFlight.catch(() => undefined);
    }
    await this.pullChain.catch(() => undefined);
    // Deferred startup work already running (pre-key batch) stops at its next yield / DB call.
    if (this.deferredStartupRun) {
      await this.deferredStartupRun.catch(() => undefined);
    }
    // Receipts now go out in the background instead of inside the pull: let the ones already
    // started finish too, so nothing writes to the stores after stop() (sign-out wipes them).
    this.pullDeferred = false;
    await this.whenReceiptsFlushed().catch(() => undefined);
  }

  /** App moved to background: drop live connection and polling. */
  async pauseForBackground(): Promise<void> {
    this.appInForeground = false;
    this.clearPullDebounce();
    await this.applyTransportPolicy();
  }

  /** App foregrounded: reconnect SignalR (or poll) and sync once. */
  async resumeFromForeground(): Promise<void> {
    if (!this.started) {
      this.appInForeground = true;
      return;
    }
    this.appInForeground = true;
    await this.applyTransportPolicy({ syncIfConnected: true });
    void this.pullPending();
    void this.receiptRetry?.flushDue();
        void this.sendRetry?.flushDue();
  }

  private schedulePullPending(): void {
    this.clearPullDebounce();
    this.pullDebounceTimer = setTimeout(() => {
      this.pullDebounceTimer = null;
      void this.pullPending();
    }, SYNC_PULL_DEBOUNCE_MS);
  }

  private clearPullDebounce(): void {
    if (this.pullDebounceTimer) {
      clearTimeout(this.pullDebounceTimer);
      this.pullDebounceTimer = null;
    }
  }

  private stopPolling(): void {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
  }

  private startPolling(): void {
    if (this.pollTimer) return;
    this.pollTimer = setInterval(() => {
      void this.onPollTick();
    }, SYNC_POLL_INTERVAL_MS);
  }

  private async onPollTick(): Promise<void> {
    void this.pullPending();
    // Opportunistically heal SignalR after auto-reconnect exhausted.
    if (
      ENABLE_SIGNALR &&
      this.appInForeground &&
      this.started &&
      !this.signalr.isConnected()
    ) {
      try {
        await this.signalr.connect();
      } catch {
        /* poll continues */
      }
    }
  }

  private async applyTransportPolicy(opts?: {
    syncIfConnected?: boolean;
  }): Promise<void> {
    if (this.applyingTransport) return;
    this.applyingTransport = true;
    try {
      if (!this.started) {
        this.stopPolling();
        await this.signalr.disconnect();
        this.signalRConnected = false;
        return;
      }

      const accessToken = await this.authStore.getAccessToken();
      const hasValidToken = Boolean(accessToken) && !isOfflineToken(accessToken);
      const decision = decideSyncTransport({
        enableSignalR: ENABLE_SIGNALR,
        signalRConnected: this.signalr.isConnected(),
        appInForeground: this.appInForeground,
        hasValidToken,
      });

      if (decision.shouldPoll) this.startPolling();
      else this.stopPolling();

      if (decision.shouldConnectSignalR) {
        if (!this.signalr.isConnected()) {
          try {
            await this.signalr.connect();
          } catch {
            if (__DEV__) {
              console.warn("[SyncService] SignalR connect failed");
            }
            this.signalRConnected = false;
            this.startPolling();
          }
        }
        if (opts?.syncIfConnected && this.signalr.isConnected()) {
          this.schedulePullPending();
        }
      } else {
        await this.signalr.disconnect();
        this.signalRConnected = false;
      }
    } finally {
      this.applyingTransport = false;
    }
  }

  async pullPending(): Promise<void> {
    const run = this.pullChain.then(() => this.pullPendingInner());
    this.pullChain = run.catch(() => {});
    return run;
  }

  private async pullPendingInner(): Promise<void> {
    if (this.outboundInFlight > 0) {
      // A user send is on the wire: pull right after it instead of dropping this pull (which
      // used to leave new messages waiting for the next push or the 30 s poll).
      this.pullDeferred = true;
      return;
    }
    if (!appLockStore.isUnlocked) {
      return;
    }
    const now = this.clock();
    if (now < this.transientBackoffUntil) {
      return;
    }
    try {
      await this.inbound.expireStaleMessageRequests();
      const envelopes = await this.messagesApi.getPending();
      const localDeviceId = await this.authStore.getDeviceId();
      if (!localDeviceId) return;

      for (const env of envelopes) {
        try {
          await this.inbound.processEnvelope(env);
        } catch {
          /* processEnvelope already isolates */
        }
      }
    } catch (e) {
      if (isQuietDbCancel(e)) {
        return;
      }
      const msg = e instanceof Error ? e.message : String(e);
      const abortedForSend =
        this.outboundInFlight > 0 &&
        (msg.includes("Aborted") || msg.includes("abort"));
      if (abortedForSend) {
        // The send that aborted this pull runs it again when it finishes.
        this.pullDeferred = true;
        if (this.outboundInFlight === 0) this.runDeferredPull();
        return;
      }
      // Network etc. — transient backoff without ack.
      this.transientBackoffUntil = this.clock() + 5_000;
      if (__DEV__) {
        console.warn("[SyncService] pullPending failed", msg);
      }
    } finally {
    }
  }

  private runDeferredPull(): void {
    if (!this.pullDeferred || this.outboundInFlight > 0 || this.stopped) return;
    this.pullDeferred = false;
    // pullPendingInner re-checks lock state / backoff itself.
    void this.pullPending().catch(() => undefined);
  }

  listMessageRequests() {
    return this.inbound.listMessageRequests();
  }

  acceptMessageRequest(quarantineId: string) {
    return this.inbound.acceptMessageRequest(quarantineId);
  }

  acceptMessageRequestsFromSender(quarantineIds: string[]) {
    return this.inbound.acceptMessageRequestsFromSender(quarantineIds);
  }

  rejectMessageRequest(quarantineId: string) {
    return this.inbound.rejectMessageRequest(quarantineId);
  }

  rejectMessageRequestsFromSender(quarantineIds: string[]) {
    return this.inbound.rejectMessageRequestsFromSender(quarantineIds);
  }

  blockSender(input: {
    senderUserId?: string;
    senderDeviceId?: string;
    senderUsername?: string;
    quarantineIds?: string[];
  }): Promise<BlockedSender> {
    return this.inbound.blockSender(input);
  }

  listBlockedSenders(): Promise<BlockedSender[]> {
    return this.inbound.listBlockedSenders();
  }

  unblockSender(senderKey: string): Promise<void> {
    return this.inbound.unblockSender(senderKey);
  }

  retryIdentityQuarantine(peerUserId: string) {
    return this.inbound.retryIdentityQuarantine(peerUserId);
  }

  /** Peer asked us to drop our Signal session so their next send uses a fresh prekey bundle. */
  async handleSessionResetRequested(fromDeviceId: string): Promise<void> {
    const all = await this.conversationStore.listAll();
    const conversation = all.find((c) => c.peerDeviceId === fromDeviceId);
    if (!conversation) return;
    await this.sessionStore.delete(
      sessionStoreKey(conversation.peerUserId, conversation.peerDeviceId),
    );
    await this.sessionStore.delete(
      protocolAddressId(conversation.peerUserId, conversation.peerDeviceId),
    );
    await this.sessionStore.delete(`${conversation.peerUserId}.1`);
    await this.sessionStore.delete(conversation.peerUserId);
    if (__DEV__) {
      console.warn(
        "[SyncService] cleared session after SessionResetRequested",
        fromDeviceId,
      );
    }
    await this.resendUnreceiptedAfterSessionReset(conversation);
  }

  /**
   * Re-encrypt and resend outbox plaintexts that were never receipted.
   * Rate-limited by OUTBOX_MAX_RESENDS per client message id.
   */
  private async resendUnreceiptedAfterSessionReset(
    conversation: Conversation,
  ): Promise<void> {
    const now = this.clock();
    await this.outboxStore.purgeExpired(now);
    if (this.mediaBlobCache) {
      await this.mediaBlobCache.purgeExpired(now);
    }
    const pending = await this.outboxStore.listPendingForPeerDevice(
      conversation.peerDeviceId,
      now,
    );
    for (const entry of pending) {
      if (entry.resendCount >= OUTBOX_MAX_RESENDS) continue;
      try {
        const built = await this.buildResendPlaintext(conversation, entry, now);
        if (!built) continue;
        const plaintext = await this.stampForMessage(entry.localMessageId, built);
        await this.encryptAndPost(conversation, plaintext);
        await this.outboxStore.incrementResend(entry.clientMessageId, now);
        const local = await this.messageStore.getByClientId(entry.clientMessageId);
        if (local && local.status === "failed") {
          await this.messageStore.updateStatus(local.id, "sent");
        }
      } catch (e) {
        if (isQuietDbCancel(e)) continue;
        if (__DEV__) {
          console.warn(
            "[SyncService] outbox resend failed",
            entry.clientMessageId,
            e instanceof Error ? e.message : e,
          );
        }
      }
    }
  }

  /**
   * Text: re-wrap plaintext with stable clientMessageId.
   * Media (full method): if server attachment still exists → resend descriptor;
   * else re-upload cached encrypted blob (new attachment id) then descriptor;
   * else descriptor-only fallback when blob over cap / evicted.
   */
  /** 1:1 text wire plaintext, with our KT head when gossip is on. */
  private textPlaintext(text: string, clientMessageId?: string): string {
    return serializeTextPayload(text, clientMessageId, this.ktGossipHead());
  }

  /**
   * Group text wire plaintext: always a v1 text payload carrying the sender's stable
   * `clientMessageId` (and the KT head when gossip has one). Every recipient device gets its OWN
   * server envelope id, and the sender only records one of them, so the server envelope id cannot
   * identify a group message across devices. The client id can: reactions (and receipts) refer to
   * it. Older group texts without it still work; only reactions to them depend on the envelope id.
   */
  private groupTextPlaintext(text: string, clientMessageId?: string): string {
    return serializeTextPayload(text, clientMessageId, this.ktGossipHead());
  }

  private ktGossipHead(): KtGossipHead | undefined {
    try {
      return this.ktGossip?.outgoing();
    } catch {
      return undefined;
    }
  }

  private async buildResendPlaintext(
    conversation: Conversation,
    entry: OutboxEntry,
    now: number,
  ): Promise<string | null> {
    if (entry.payloadKind !== "media") {
      return serializeTextPayload(entry.plaintext, entry.clientMessageId);
    }

    let descriptor: MediaPayload | null = null;
    try {
      const parsed = parseSignalPlaintext(entry.plaintext);
      if (parsed.kind === "media") descriptor = parsed.payload;
    } catch {
      descriptor = null;
    }
    if (!descriptor) return null;
    descriptor = {
      ...descriptor,
      clientMessageId: entry.clientMessageId,
    };

    const attachmentId = entry.mediaAttachmentId ?? descriptor.attachmentId;
    let serverOk = false;
    if (this.attachmentExists && attachmentId) {
      try {
        serverOk = await this.attachmentExists(attachmentId);
      } catch {
        serverOk = false;
      }
    }

    if (serverOk) {
      return serializeMediaPayload({ ...descriptor, attachmentId });
    }

    const blob =
      this.mediaBlobCache != null
        ? await this.mediaBlobCache.get(entry.clientMessageId, now)
        : null;

    if (blob && this.reuploadMediaBlob) {
      const fresh = await this.reuploadMediaBlob({
        conversation,
        clientMessageId: entry.clientMessageId,
        descriptor,
        ciphertext: blob.ciphertext,
      });
      const next = {
        ...fresh,
        clientMessageId: entry.clientMessageId,
      };
      await this.outboxStore.upsertPending({
        clientMessageId: entry.clientMessageId,
        localMessageId: entry.localMessageId,
        conversationId: entry.conversationId,
        peerUserId: entry.peerUserId,
        peerDeviceId: entry.peerDeviceId,
        plaintext: serializeMediaPayload(next),
        createdAt: entry.createdAt,
        expiresAt: entry.expiresAt,
        payloadKind: "media",
        mediaAttachmentId: next.attachmentId,
        mediaBlobCached: true,
        resendCount: entry.resendCount,
      });
      return serializeMediaPayload(next);
    }

    // Fallback: descriptor-only (receiver may fail download if attachment gone).
    return serializeMediaPayload(descriptor);
  }

  /**
   * Re-encrypt pending group outbox entries with the current sender key
   * (plaintext stays in SQLCipher; ciphertext is never reused across rotations).
   */
  async flushGroupOutbox(): Promise<void> {
    if (!this.groupSenderKeyService) return;
    const now = this.clock();
    await this.outboxStore.purgeExpired(now);
    if (this.mediaBlobCache) {
      await this.mediaBlobCache.purgeExpired(now);
    }
    const pending = await this.outboxStore.listPendingGroups(now);
    for (const entry of pending) {
      if (!entry.groupId) continue;
      if (entry.resendCount >= OUTBOX_MAX_RESENDS) continue;
      try {
        const local = await this.messageStore.getByClientId(entry.clientMessageId);
        // Text: only auto-resend when the local row failed (sendRetry / explicit flush).
        // Media: also resend when the server attachment is gone (blob cache rebuild).
        if (entry.payloadKind !== "media") {
          if (!local || local.status !== "failed") continue;
        } else if (local && local.status !== "failed" && this.attachmentExists) {
          const attId = entry.mediaAttachmentId;
          if (attId) {
            try {
              if (await this.attachmentExists(attId)) continue;
            } catch {
              /* treat as missing → resend */
            }
          }
        }
        const body =
          entry.payloadKind === "media"
            ? await this.buildGroupResendPlaintext(entry, now)
            : this.groupTextPlaintext(entry.plaintext, entry.clientMessageId);
        if (!body) continue;
        await this.groupSenderKeyService.encryptAndSendGroupPlaintext(
          entry.groupId,
          await this.stampForMessage(entry.localMessageId, body),
        );
        await this.outboxStore.incrementResend(entry.clientMessageId, now);
        if (local && local.status === "failed") {
          await this.messageStore.updateStatus(local.id, "sent");
        }
      } catch (e) {
        if (isQuietDbCancel(e)) continue;
        if (__DEV__) {
          console.warn(
            "[SyncService] group outbox resend failed",
            entry.clientMessageId,
            e instanceof Error ? e.message : e,
          );
        }
      }
    }
  }

  private async buildGroupResendPlaintext(
    entry: OutboxEntry,
    now: number,
  ): Promise<string | null> {
    const conversation: Conversation = {
      id: entry.conversationId,
      peerUserId: entry.peerUserId,
      peerUsername: `group:${(entry.groupId ?? "x").slice(0, 8)}`,
      peerDeviceId: "group",
      lastMessagePreview: "",
      lastMessageAt: 0,
      unreadCount: 0,
    };
    return this.buildResendPlaintext(conversation, entry, now);
  }

  /**
   * Send a 1:1 text. Resolves when it is delivered (or rejects when it failed); the local
   * "pending" row — and with it the bubble — exists long before that. UIs that want to clear the
   * composer immediately use {@link enqueueOutgoing}.
   */
  async sendOutgoing(conversationId: string, text: string): Promise<void> {
    const queued = await this.enqueueOutgoing(conversationId, text);
    await queued.delivered;
  }

  /**
   * Optimistic send: stores the pending row right away (in tap order, without waiting for an
   * earlier send's network round trip) and returns; encryption + upload run on the send chain
   * in the same order. Rejects only when nothing was stored (guard, limit, unknown chat) — such
   * errors are marked {@link markSendNotQueued}. Delivery failures surface on `delivered` and on
   * the row's status (failed → retry queue).
   */
  async enqueueOutgoing(conversationId: string, text: string): Promise<QueuedOutgoingSend> {
    let prepared: PreparedOutgoingText;
    try {
      this.sendGuard();
      assertMessageTextWithinLimit(text);
      const run = this.insertChain.then(() => this.prepareOutgoingText(conversationId, text));
      this.insertChain = run.then(
        () => undefined,
        () => undefined,
      );
      prepared = await run;
    } catch (e) {
      throw markSendNotQueued(e);
    }
    const delivered = this.sendChain.then(() => this.deliverOutgoingText(prepared));
    this.sendChain = delivered.catch(() => {});
    // Callers that only look at the row status must not see an unhandled rejection.
    delivered.catch(() => undefined);
    return { localMessageId: prepared.id, clientMessageId: prepared.clientId, delivered };
  }

  private async prepareOutgoingText(
    conversationId: string,
    text: string,
  ): Promise<PreparedOutgoingText> {
    const conversation = await this.conversationStore.getById(conversationId);
    if (!conversation) throw new Error("Conversation not found");

    const local = await this.identityStore.getLocalIdentity();
    const deviceId = local?.deviceId ?? "local-device";
    const clientId = randomUUID();
    const id = randomUUID();
    const createdAt = this.clock();

    const optimistic: LocalMessage = {
      id,
      clientId,
      conversationId,
      direction: "outgoing",
      kind: "text",
      plaintext: text,
      status: "pending",
      senderDeviceId: deviceId,
      createdAt,
    };
    await this.messageStore.insert(optimistic);
    if (this.sendRetry) {
      await this.sendRetry.stageOutgoing({
        clientMessageId: clientId,
        localMessageId: id,
        conversationId,
        plaintext: text,
        createdAt,
        nextAttemptAt: createdAt,
      });
    }
    const ttlSec = (await this.disappearing?.ttlFor(conversationId)) ?? 0;
    await this.disappearing?.trackOutgoing({ id, conversationId, isGroup: false }, ttlSec, createdAt);
    return { conversationId, text, id, clientId, createdAt, ttlSec };
  }

  private async deliverOutgoingText(p: PreparedOutgoingText): Promise<void> {
    const { conversationId, text, id, clientId, createdAt, ttlSec } = p;
    try {
      // Re-read: the conversation (device, preview) may have changed while this waited its turn.
      const conversation = await this.conversationStore.getById(conversationId);
      if (!conversation) throw new Error("Conversation not found");
      const result = await this.encryptAndPost(
        conversation,
        withExpiry(this.textPlaintext(text, clientId), ttlSec),
        { sentAt: createdAt },
      );
      await this.messageStore.updateServerEnvelopeId(id, result.envelopeId);
      await this.messageStore.updateStatus(id, "sent");
      await this.sendRetry?.markDelivered(clientId);
      const rawPreview = text.slice(0, 120);
      const storedPreview = ttlSec > 0 && this.disappearing
        ? await this.disappearing.sealPreviewIfExpiring(conversationId, rawPreview, id)
        : rawPreview;
      await this.conversationStore.upsert({
        ...conversation,
        lastMessagePreview: storedPreview,
        lastMessageAt: createdAt,
      });
      await this.outboxStore.upsertPending({
        clientMessageId: clientId,
        localMessageId: id,
        conversationId,
        peerUserId: conversation.peerUserId,
        peerDeviceId: conversation.peerDeviceId,
        plaintext: text,
        payloadKind: "text",
        createdAt,
        expiresAt: createdAt + OUTBOX_TTL_MS,
      });
      await this.outboxStore.trimConversation(
        conversationId,
        OUTBOX_MAX_PER_CONVERSATION,
      );
    } catch (e) {
      this.sendRetry?.releaseInFlight(clientId);
      if (isQuietDbCancel(e)) {
        // Keep optimistic row pending; queue for unlock flush — never mark failed.
        if (this.sendRetry) {
          try {
            const now = this.clock();
            await this.sendRetry.enqueueFailed({
              clientMessageId: clientId,
              localMessageId: id,
              conversationId,
              plaintext: text,
              createdAt: now,
              nextAttemptAt: now,
            });
          } catch (enqueueErr) {
            if (!isQuietDbCancel(enqueueErr)) throw enqueueErr;
          }
        }
        return;
      }
      await this.messageStore.updateStatus(id, "failed");
      if (this.sendRetry) {
        const now = this.clock();
        await this.sendRetry.enqueueFailed({
          clientMessageId: clientId,
          localMessageId: id,
          conversationId,
          plaintext: text,
          createdAt: now,
          nextAttemptAt: now,
        });
        void this.sendRetry.flushDue();
      }
      throw e instanceof Error
        ? e
        : new Error("Message could not be delivered. Check connection and try again.");
    }
  }

  /** Group text; same contract as {@link sendOutgoing}. */
  async sendGroupOutgoing(groupId: string, text: string): Promise<void> {
    const queued = await this.enqueueGroupOutgoing(groupId, text);
    await queued.delivered;
  }

  /** Group counterpart of {@link enqueueOutgoing} (sender-key fan-out runs on the send chain). */
  async enqueueGroupOutgoing(groupId: string, text: string): Promise<QueuedOutgoingSend> {
    let prepared: PreparedOutgoingText;
    try {
      this.sendGuard();
      assertMessageTextWithinLimit(text);
      const run = this.insertChain.then(() => this.prepareGroupOutgoingText(groupId, text));
      this.insertChain = run.then(
        () => undefined,
        () => undefined,
      );
      prepared = await run;
    } catch (e) {
      throw markSendNotQueued(e);
    }
    const delivered = this.sendChain.then(() => this.deliverGroupOutgoingText(prepared));
    this.sendChain = delivered.then(
      () => undefined,
      () => undefined,
    );
    delivered.catch(() => undefined);
    return { localMessageId: prepared.id, clientMessageId: prepared.clientId, delivered };
  }

  private async prepareGroupOutgoingText(
    groupId: string,
    text: string,
  ): Promise<PreparedOutgoingText> {
    if (!this.groupSenderKeyService) {
      throw new Error("Group crypto not ready");
    }
    const group = await this.groupStore?.getGroup(groupId);
    if (!group) throw new Error("Group not found");

    const local = await this.identityStore.getLocalIdentity();
    const deviceId = local?.deviceId ?? "local-device";
    if (local) {
      this.groupSenderKeyService.setLocalIdentity(local.userId, local.deviceId);
    }
    const clientId = randomUUID();
    const id = randomUUID();
    const createdAt = this.clock();

    const optimistic = {
      id,
      clientId,
      conversationId: groupId,
      direction: "outgoing" as const,
      kind: "text" as const,
      plaintext: text,
      status: "pending" as const,
      senderDeviceId: deviceId,
      createdAt,
    };
    await this.messageStore.insert(optimistic);
    if (this.sendRetry) {
      await this.sendRetry.stageOutgoing({
        clientMessageId: clientId,
        localMessageId: id,
        conversationId: groupId,
        plaintext: text,
        createdAt,
        nextAttemptAt: createdAt,
      });
    }
    const ttlSec = (await this.disappearing?.ttlFor(groupId)) ?? 0;
    await this.disappearing?.trackOutgoing({ id, conversationId: groupId, isGroup: true }, ttlSec, createdAt);
    return { conversationId: groupId, text, id, clientId, createdAt, ttlSec };
  }

  private async deliverGroupOutgoingText(p: PreparedOutgoingText): Promise<void> {
    const { conversationId: groupId, text, id, clientId, createdAt, ttlSec } = p;
    try {
      if (!this.groupSenderKeyService) {
        throw new Error("Group crypto not ready");
      }
      const result = await this.groupSenderKeyService.encryptAndSendGroupText(
        groupId,
        withExpiry(this.groupTextPlaintext(text, clientId), ttlSec),
      );
      const envelopeId = result.envelopeIds[0] ?? clientId;
      await this.messageStore.updateServerEnvelopeId(id, envelopeId);
      await this.messageStore.updateStatus(id, "sent");
      await this.sendRetry?.markDelivered(clientId);
      const rawGroupPreview = text.slice(0, 120);
      const storedGroupPreview = ttlSec > 0 && this.disappearing
        ? await this.disappearing.sealPreviewIfExpiring(groupId, rawGroupPreview, id)
        : rawGroupPreview;
      await this.groupStore?.touchPreview(groupId, storedGroupPreview, createdAt);
      await this.outboxStore.upsertPending({
        clientMessageId: clientId,
        localMessageId: id,
        conversationId: groupId,
        peerUserId: "group",
        peerDeviceId: "group",
        plaintext: text,
        payloadKind: "text",
        groupId,
        createdAt,
        expiresAt: createdAt + OUTBOX_TTL_MS,
      });
      await this.outboxStore.trimConversation(groupId, OUTBOX_MAX_PER_CONVERSATION);
    } catch (e) {
      this.sendRetry?.releaseInFlight(clientId);
      if (isQuietDbCancel(e)) {
        if (this.sendRetry) {
          try {
            const now = this.clock();
            await this.sendRetry.enqueueFailed({
              clientMessageId: clientId,
              localMessageId: id,
              conversationId: groupId,
              plaintext: text,
              createdAt: now,
              nextAttemptAt: now,
            });
          } catch (enqueueErr) {
            if (!isQuietDbCancel(enqueueErr)) throw enqueueErr;
          }
        }
        return;
      }
      await this.messageStore.updateStatus(id, "failed");
      if (this.sendRetry) {
        const now = this.clock();
        await this.sendRetry.enqueueFailed({
          clientMessageId: clientId,
          localMessageId: id,
          conversationId: groupId,
          plaintext: text,
          createdAt: now,
          nextAttemptAt: now,
        });
        void this.sendRetry.flushDue();
      }
      throw e instanceof Error
        ? e
        : new Error("Group message could not be delivered. Check connection and try again.");
    }
  }

  async sendOutgoingMedia(
    conversationId: string,
    input: OutgoingMediaInput & { groupId?: string },
  ): Promise<void> {
    this.sendGuard();
    if (!this.mediaTransfer) throw new Error("Media transfer is not initialized");
    const run = this.sendChain.then(() =>
      this.mediaTransfer!.sendOutgoingMedia({
        conversationId,
        ...input,
      }),
    );
    this.sendChain = run.catch(() => {});
    return run;
  }

  async sendGroupOutgoingMedia(
    groupId: string,
    input: OutgoingMediaInput,
  ): Promise<void> {
    return this.sendOutgoingMedia(groupId, { ...input, groupId });
  }

  /**
   * Encrypt + POST one Signal plaintext to every verified device of the peer (and our own other
   * devices). The SignalR WebSocket stays connected: the old `runWithTransportPaused` teardown
   * (disconnect → send → reconnect on every send and every receipt) dates from a long-polling
   * transport that held Android HTTP slots; native now always uses WebSockets (skipNegotiation)
   * on RN's separate WebSocket client and every REST call is `Connection: close` over XHR, so
   * there is nothing to free — the teardown only cost a reconnect, a poll fallback and a pull.
   *
   * `background` (delivery / read receipts): does not count as a user send, so it never defers
   * inbox pulls.
   */
  encryptAndPost(
    conversation: Conversation,
    plaintext: string,
    opts?: { background?: boolean; sentAt?: number },
  ): Promise<{ envelopeId: string }> {
    const run = this.encryptAndPostNow(conversation, plaintext, opts);
    if (opts?.background) {
      this.backgroundSends.add(run);
      void run
        .catch(() => undefined)
        .finally(() => {
          this.backgroundSends.delete(run);
        });
    }
    return run;
  }

  private async encryptAndPostNow(
    conversation: Conversation,
    plaintext: string,
    opts?: { background?: boolean; sentAt?: number },
  ): Promise<{ envelopeId: string }> {
    const userSend = !opts?.background;
    if (userSend) this.outboundInFlight++;
    try {
      const targets = await this.resolveFanOutTargets(conversation);
      // Phase 3 round 1: our own other devices get a sent transcript (who it went to + the exact
      // payload) for user content, the timer as is, and nothing for receipts / control traffic.
      const copy = ownCopyKind(plaintext);
      const ownPlaintext =
        copy === "transcript"
          ? serializeSentTranscript({ to: conversation.peerUserId, ts: opts?.sentAt ?? this.clock(), inner: plaintext })
          : copy === "as_is"
            ? plaintext
            : null;
      let primaryEnvelopeId = "";
      let peerDelivered = 0;
      let peerSkipped: unknown = null;
      for (const target of targets) {
        const isPeer = target.userId === conversation.peerUserId;
        // Peer devices come first; no own-device copies of a message no peer device got.
        if (!isPeer && peerDelivered === 0) break;
        if (!isPeer && ownPlaintext === null) continue;
        let result: { envelopeId: string };
        try {
          const wirePlaintext = await this.withDeliveryKey(isPeer ? plaintext : ownPlaintext!);
          const payload = await this.signalService.encryptOutgoing(
            target.userId,
            target.deviceId,
            wirePlaintext,
          );
          const sealedRes = await this.sealedSender?.trySendSealedMessage({
            recipientUserId: payload.recipientUserId,
            recipientDeviceId: payload.recipientDeviceId,
            messageType: payload.messageType,
            ciphertextBase64: payload.ciphertextBase64,
          });
          result = sealedRes ?? await this.messagesApi.send({
            recipientUserId: payload.recipientUserId,
            recipientDeviceId: payload.recipientDeviceId,
            messageType: payload.messageType,
            ciphertextBase64: payload.ciphertextBase64,
          });
        } catch (e) {
          // Step 9: a device still in the signed list but gone on the server (logged out), or
          // one the gate refuses (bundle key ≠ list key) is skipped — never the whole send.
          if (isSkippableDeviceError(e)) {
            if (isPeer) peerSkipped = e;
            continue;
          }
          // Own-device sync copies are best effort (the peer already has the message).
          if (!isPeer && peerDelivered > 0) continue;
          throw e;
        }
        if (isPeer) peerDelivered++;
        if (
          isPeer &&
          target.deviceId === conversation.peerDeviceId
        ) {
          primaryEnvelopeId = result.envelopeId;
        } else if (!primaryEnvelopeId) {
          primaryEnvelopeId = result.envelopeId;
        }
      }
      if (peerDelivered === 0) {
        throw peerSkipped instanceof Error
          ? peerSkipped
          : new Error("None of this contact's devices can receive messages right now.");
      }
      return { envelopeId: primaryEnvelopeId };
    } finally {
      if (userSend) {
        this.outboundInFlight--;
        if (this.outboundInFlight === 0) this.runDeferredPull();
      }
    }
  }

  /**
   * Peer devices + own other devices (sent-message sync). Dedupes by deviceId.
   * With a verified directory only its devices are used (never the conversation's stored device
   * on its own); without one (legacy unit tests) the conversation device is the only target.
   */
  private async resolveFanOutTargets(
    conversation: Conversation,
  ): Promise<FanOutDevice[]> {
    const byDevice = new Map<string, FanOutDevice>();
    if (!this.deviceDirectory) {
      byDevice.set(conversation.peerDeviceId, {
        userId: conversation.peerUserId,
        deviceId: conversation.peerDeviceId,
      });
      return [...byDevice.values()];
    }

    const peerDevices = await this.deviceDirectory.sendableDevices(
      conversation.peerUserId,
    );
    // Keep the conversation's device first (its envelope id is the primary one) when verified.
    const ordered = [
      ...peerDevices.filter((d) => d.deviceId === conversation.peerDeviceId),
      ...peerDevices.filter((d) => d.deviceId !== conversation.peerDeviceId),
    ];
    for (const d of ordered) {
      byDevice.set(d.deviceId, {
        userId: conversation.peerUserId,
        deviceId: d.deviceId,
      });
    }
    if (byDevice.size === 0) {
      throw new Error(
        "This contact has no verified device that can receive messages right now.",
      );
    }

    const local = await this.identityStore.getLocalIdentity();
    if (local) {
      try {
        const own = await this.deviceDirectory.sendableDevices(local.userId);
        for (const d of own) {
          if (d.deviceId === local.deviceId) continue;
          byDevice.set(d.deviceId, {
            userId: local.userId,
            deviceId: d.deviceId,
          });
        }
      } catch (e) {
        if (__DEV__) {
          console.warn(
            "[SyncService] own verified devices unavailable",
            e instanceof Error ? e.message : e,
          );
        }
      }
    }

    return [...byDevice.values()];
  }

  /**
   * Phase 3 round 1: one plaintext to every other ACTIVE own device of the verified list (read
   * notices). Returns how many got it; 0 when this account has no other device. A failure worth
   * retrying throws (the caller retries every device; receivers are idempotent).
   */
  private async postToOwnDevices(plaintext: string): Promise<number> {
    const local = await this.identityStore.getLocalIdentity();
    if (!local || !this.deviceDirectory) return 0;
    const devices = (await this.deviceDirectory.sendableDevices(local.userId)).filter(
      (d) => d.deviceId !== local.deviceId,
    );
    let sent = 0;
    let failure: unknown = null;
    for (const d of devices) {
      try {
        const wireOwn = await this.withDeliveryKey(plaintext);
        const payload = await this.signalService.encryptOutgoing(local.userId, d.deviceId, wireOwn);
        const sealedOwn = await this.sealedSender?.trySendSealedMessage({
          recipientUserId: payload.recipientUserId,
          recipientDeviceId: payload.recipientDeviceId,
          messageType: payload.messageType,
          ciphertextBase64: payload.ciphertextBase64,
        });
        if (!sealedOwn) {
          await this.messagesApi.send({
            recipientUserId: payload.recipientUserId,
            recipientDeviceId: payload.recipientDeviceId,
            messageType: payload.messageType,
            ciphertextBase64: payload.ciphertextBase64,
          });
        }
        sent++;
      } catch (e) {
        if (isSkippableDeviceError(e)) continue;
        failure = e;
      }
    }
    if (failure) throw failure;
    return sent;
  }

  /**
   * Phase 3 round 1: the user saw these messages on this device. Incoming ones are marked read
   * (badge, disappearing clock from now) and queued as a read notice for our other devices.
   * 1:1 (ChatRoom) and groups (GroupRoom) call this through the same hook.
   */
  async markMessagesRead(conversationId: string, messages: readonly LocalMessage[]): Promise<number> {
    const incoming = messages.filter((m) => m.direction === "incoming" && m.kind !== "system" && m.senderDeviceId !== "system");
    if (incoming.length === 0) return 0;
    const now = this.clock();
    const group = this.groupStore ? await this.groupStore.getGroup(conversationId) : null;
    const chatKey = group ? group.id : (await this.conversationStore.getById(conversationId))?.peerUserId;
    if (!chatKey) return 0;
    const fresh = await this.inbound.applyReads(
      incoming.map((m) => ({ message: m, readAtMs: now })),
      { isGroup: !!group },
    );
    if (fresh.length === 0) return 0;
    const items: ReadSyncItem[] = fresh.filter((m) => !!m.clientId).map((m) => {
      const it: ReadSyncItem = { c: chatKey, m: m.clientId!, a: now };
      if (group) it.g = true;
      if (m.senderUserId) it.s = m.senderUserId;
      return it;
    });
    try {
      await this.readSync.enqueue(items);
    } catch (e) {
      if (!isQuietDbCancel(e)) throw e;
    }
    return fresh.length;
  }

  /** Send queued read notices now (tests; the app relies on the random-delay timer). */
  flushReadSync(): Promise<number> {
    return this.readSync.flush();
  }

  async sendReaction(input: {
    conversationId: string;
    targetServerEnvelopeId: string;
    /** Round 9 flake fix: the reacted message's stable client id (groups: identifies it on every device). */
    targetClientMessageId?: string;
    emoji: string;
    op: ReactionOp;
    /** When set, reaction is fan-out via Sender Keys. */
    groupId?: string;
  }): Promise<void> {
    this.sendGuard();
    const ttlSec = (await this.disappearing?.ttlFor(input.groupId ?? input.conversationId)) ?? 0;
    const plaintext = withExpiry(
      serializeReactionPayload({
        op: input.op,
        targetServerEnvelopeId: input.targetServerEnvelopeId,
        targetClientMessageId: input.targetClientMessageId,
        emoji: input.emoji,
      }),
      ttlSec,
    );
    if (input.groupId) {
      if (!this.groupSenderKeyService) throw new Error("Group crypto not ready");
      await this.groupSenderKeyService.encryptAndSendGroupPlaintext(
        input.groupId,
        plaintext,
      );
      return;
    }
    const conversation = await this.conversationStore.getById(input.conversationId);
    if (!conversation) throw new Error("Conversation not found");
    await this.encryptAndPost(conversation, plaintext);
  }

  async sendGroupControl(
    groupId: string,
    event: "added" | "removed" | "left" | "renamed",
    opts?: { subjectUserId?: string; name?: string },
  ): Promise<void> {
    if (!this.groupSenderKeyService) throw new Error("Group crypto not ready");
    await this.groupSenderKeyService.sendGroupControl(groupId, event, opts);
    // Round 6: a member who was just added learns the group's timer.
    if (event === "added" && this.disappearing) {
      try {
        await this.disappearing.rebroadcastGroupTimer(groupId);
      } catch (e) {
        if (__DEV__) console.warn("[SyncService] timer rebroadcast failed", e instanceof Error ? e.message : e);
      }
    }
  }

  /** Mark outgoing group messages as read by us; send E2EE read receipts to each sender. */
  async markGroupMessagesRead(
    groupId: string,
    messages: { clientMessageId: string; senderUserId: string; senderDeviceId: string }[],
  ): Promise<void> {
    if (!this.groupReceiptStore || messages.length === 0) return;
    const local = await this.identityStore.getLocalIdentity();
    if (!local) return;
    const bySender = new Map<string, { userId: string; deviceId: string; ids: string[] }>();
    const now = this.clock();
    for (const m of messages) {
      if (m.senderUserId === local.userId) continue;
      await this.groupReceiptStore.upsert({
        groupId,
        clientMessageId: m.clientMessageId,
        fromUserId: local.userId,
        fromDeviceId: local.deviceId,
        kind: "read",
        at: now,
      });
      const key = `${m.senderUserId}:${m.senderDeviceId}`;
      const bucket = bySender.get(key) ?? {
        userId: m.senderUserId,
        deviceId: m.senderDeviceId,
        ids: [],
      };
      bucket.ids.push(m.clientMessageId);
      bySender.set(key, bucket);
    }
    for (const bucket of bySender.values()) {
      const conversation = {
        id: groupId,
        peerUserId: bucket.userId,
        peerUsername: bucket.userId.slice(0, 8),
        peerDeviceId: bucket.deviceId,
        lastMessagePreview: "",
        lastMessageAt: 0,
        unreadCount: 0,
      };
      await this.encryptAndPost(
        conversation,
        serializeReceiptPayload(bucket.ids, { kind: "read", groupId }),
        { background: true },
      );
    }
  }

  /**
   * N4-14: send E2EE 1:1 read receipts for viewed incoming messages.
   * Respects the readReceiptsEnabled privacy toggle and deduplicates by clientMessageId.
   */
  async sendDirectReadReceipts(
    conversationId: string,
    clientMessageIds: readonly string[],
  ): Promise<boolean> {
    if (!this.readReceiptsEnabled() || clientMessageIds.length === 0) return false;
    const conversation = await this.conversationStore.getById(conversationId);
    if (!conversation) return false;
    const freshIds: string[] = [];
    for (const rawId of clientMessageIds) {
      if (!rawId || this.sentDirectReadReceipts.has(rawId)) continue;
      this.sentDirectReadReceipts.add(rawId);
      freshIds.push(rawId);
    }
    if (freshIds.length === 0) return false;
    try {
      await this.encryptAndPost(
        conversation,
        serializeReceiptPayload(freshIds, { kind: "read" }),
        { background: true },
      );
      return true;
    } catch (e) {
      for (const id of freshIds) this.sentDirectReadReceipts.delete(id);
      throw e;
    }
  }

  getGroupReceiptAggregate(groupId: string, clientMessageId: string) {
    return this.groupReceiptStore?.aggregate(groupId, clientMessageId) ?? null;
  }

}
