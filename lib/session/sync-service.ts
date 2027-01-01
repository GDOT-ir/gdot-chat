import { devWarn } from "@/lib/ui/logger";
import { isDevicePendingError } from "@/lib/api/api-client";
import type { MessagesApi } from "@/lib/api/messages-api";
import type { SignalRClient } from "@/lib/api/signalr-client";
import {
  MessageChangeBus,
  withMessageChangeNotifications,
  type MessageChangeListener,
} from "@/lib/chat/message-change-bus";
import { randomUUID } from "@/lib/crypto/random-id";
import type { SignalService } from "@/lib/crypto/signal-service";
import type { BlockedSender } from "@/lib/db/blocked-sender-store";
import type { IConversationStore } from "@/lib/db/conversation-store";
import { isQuietDbCancel } from "@/lib/db/db-errors";
import { MemorySessionResetCooldownStore } from "@/lib/db/envelope-attempt-store";
import type { IGroupReceiptStore } from "@/lib/db/group-receipt-store";
import type { IGroupStore } from "@/lib/db/group-store";
import type { IIdentityStore } from "@/lib/db/identity-store";
import type { IMessageStore } from "@/lib/db/message-store";
import type { IOutboxStore } from "@/lib/db/outbox-store";
import { MemoryOwnSyncStore, type IOwnSyncStore } from "@/lib/db/own-sync-store";
import type { IReactionStore } from "@/lib/db/reaction-store";
import type { ISessionStore } from "@/lib/db/session-store";
import type { Conversation, LocalMessage } from "@/lib/db/types";
import type { KtGossip } from "@/lib/identity/kt-verifier";
import type { IMediaBlobCache } from "@/lib/media/media-blob-cache";
import type { MediaTransferService } from "@/lib/media/media-transfer";
import { assertMessageTextWithinLimit } from "@/lib/protocol/message-limits";
import type { ReactionOp } from "@/lib/protocol/payload";
import { appLockStore } from "@/lib/session/app-lock-store";
import { isOfflineToken, type AuthStore } from "@/lib/session/auth-store";
import type { DisappearingService } from "@/lib/session/disappearing/disappearing-service";
import type { GroupSenderKeyService } from "@/lib/session/group-sender-key-service";
import type { GroupSyncService } from "@/lib/session/group-sync-service";
import { systemClock, type Clock } from "@/lib/session/inbound/constants";
import type { InboundEnvelopeProcessor } from "@/lib/session/inbound/inbound-envelope-processor";
import { ReadSyncService } from "@/lib/session/own-sync/read-sync-service";
import type { ReceiptRetryService } from "@/lib/session/receipt-retry";
import type { SealedSenderService } from "@/lib/session/sealed-sender-service";
import { MemoryFirstContactConsentStore, type IFirstContactConsentStore } from "@/lib/session/sealed-sender/first-contact-consent";
import { markSendNotQueued } from "@/lib/session/send-errors";
import type { SendRetryService } from "@/lib/session/send-retry";
import { AckBackoffController } from "./sync/ack-backoff";
import { SyncFetchAndAck } from "./sync/fetch-and-ack";
import {
  createInboundProcessor,
  createReceiptRetryService,
  createSendRetryService,
  type InboundFactoryHost,
} from "./sync/inbound-factory";
import { SyncOutgoingSender } from "./sync/outgoing-sender";
import { SyncReceiptsHelper } from "./sync/receipts";
import { SyncTransportController } from "./sync/transport-controller";
import {
  isSkippableDeviceError,
  type FanOutDevice,
  type OutgoingMediaInput,
  type PreparedOutgoingText,
  type QueuedOutgoingSend,
  type ReactionAppliedHandler,
  type SyncErrorHandler,
  type SyncServiceDeviceDirectory,
  type SyncServiceInboundDeps,
} from "./sync/types";

export { isSkippableDeviceError };
export type {
  FanOutDevice,
  MessageChangeListener,
  OutgoingMediaInput,
  QueuedOutgoingSend,
  ReactionAppliedHandler,
  SyncErrorHandler,
  SyncServiceDeviceDirectory,
  SyncServiceInboundDeps,
};

export class SyncService {
  readonly instanceId = randomUUID();
  private started = false;
  private onError: SyncErrorHandler | null = null;
  private onReactionApplied: ReactionAppliedHandler | null = null;
  private pullChain: Promise<void> = Promise.resolve();
  private sendChain: Promise<void> = Promise.resolve();
  private insertChain: Promise<void> = Promise.resolve();
  private startInFlight: Promise<void> | null = null;
  private outboundInFlight = 0;
  private readonly backgroundSends = new Set<Promise<unknown>>();
  private pullDeferred = false;
  private stopped = false;
  private readonly messageChanges: MessageChangeBus;
  private readonly messageRequestListeners = new Set<() => void>();
  private readonly peerDeliveryKeyListeners = new Set<(deviceId: string) => void | Promise<unknown>>();
  private signalRConnected = false;
  private readonly onSyncConnected?: () => void | Promise<void>;
  private peerSealedRetryTimer: ReturnType<typeof setInterval> | null = null;
  private appInForeground = true;
  private readonly inbound: InboundEnvelopeProcessor;
  private readonly sessionStore: ISessionStore;
  private readonly clock: Clock;
  private readonly sessionResetCooldown = new MemorySessionResetCooldownStore();
  private readonly outboxStore: IOutboxStore;
  private readonly receiptRetry: ReceiptRetryService | null;
  private readonly sendRetry: SendRetryService | null;
  private readonly deviceDirectory: SyncServiceDeviceDirectory | null;
  private readonly mediaBlobCache: IMediaBlobCache | null;
  private readonly reuploadMediaBlob: SyncServiceInboundDeps["reuploadMediaBlob"] | null;
  private readonly attachmentExists: SyncServiceInboundDeps["attachmentExists"] | null;
  private groupSenderKeyService: GroupSenderKeyService | null;
  private groupSyncService: GroupSyncService | null;
  private readonly groupStore: IGroupStore | null;
  private readonly groupReceiptStore: IGroupReceiptStore | null;
  private readonly ktGossip: KtGossip | null;
  private readonly sendGuard: () => void;
  private readonly ownSyncStore: IOwnSyncStore;
  private readonly readSync: ReadSyncService;
  private readonly readReceiptsEnabled: () => boolean;
  private disappearing: DisappearingService | null = null;
  private sealedSender: SealedSenderService | null = null;
  private firstContactConsentStore: IFirstContactConsentStore = new MemoryFirstContactConsentStore();
  private controlOutboxFlusher: ((deviceId?: string) => Promise<unknown>) | null = null;
  private readonly ackBackoff: AckBackoffController;
  private readonly outgoing: SyncOutgoingSender;
  private readonly fetchAndAck: SyncFetchAndAck;
  private readonly receipts: SyncReceiptsHelper;
  private readonly transport: SyncTransportController;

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

    this.onSyncConnected = inboundDeps.onSyncConnected;
    this.transport = new SyncTransportController({
      signalr,
      signalService,
      authStore,
      getMediaTransfer: () => this.mediaTransfer,
      isStarted: () => this.started,
      isStopped: () => this.stopped,
      isAppInForeground: () => this.appInForeground,
      setSignalRConnected: (connected) => { this.signalRConnected = connected; },
      pullPending: () => this.pullPending(),
    });

    this.outgoing = new SyncOutgoingSender({
      messagesApi,
      signalService,
      messageStore,
      conversationStore,
      identityStore,
      sessionStore: this.sessionStore,
      outboxStore: this.outboxStore,
      sendRetry: null,
      deviceDirectory: this.deviceDirectory,
      mediaBlobCache: this.mediaBlobCache,
      reuploadMediaBlob: this.reuploadMediaBlob,
      attachmentExists: this.attachmentExists,
      groupStore: this.groupStore,
      blockedSenderStore: inboundDeps?.blockedSenderStore ?? null,
      ktGossip: this.ktGossip,
      clock: this.clock,
      backgroundSends: this.backgroundSends,
      getGroupSenderKeyService: () => this.groupSenderKeyService,
      getDisappearing: () => this.disappearing,
      getSealedSender: () => this.sealedSender,
      getFirstContactConsentStore: () => this.firstContactConsentStore,
      incOutboundInFlight: () => {
        this.outboundInFlight++;
      },
      decOutboundInFlight: () => {
        this.outboundInFlight--;
        if (this.outboundInFlight === 0) this.fetchAndAck.runDeferredPull();
      },
    });

    this.readSync = new ReadSyncService({
      store: this.ownSyncStore,
      sendToOwnDevices: (plaintext) => this.outgoing.postToOwnDevices(plaintext),
      clock: this.clock,
      ...(inboundDeps.readSyncDelayMs ? { delayMs: inboundDeps.readSyncDelayMs } : {}),
      ...(inboundDeps.readSyncTimers
        ? { setTimer: inboundDeps.readSyncTimers.set, clearTimer: inboundDeps.readSyncTimers.clear }
        : {}),
    });

    this.ackBackoff = new AckBackoffController({
      ack: (envelopeId) => messagesApi.ack(envelopeId),
      clock: this.clock,
    });
    const ackAwareMessagesApi = Object.create(messagesApi) as MessagesApi;
    ackAwareMessagesApi.ack = (envelopeId: string) => this.ackBackoff.ack(envelopeId);

    const factoryHost: InboundFactoryHost = {
      messagesApi: ackAwareMessagesApi,
      signalService,
      messageStore,
      conversationStore,
      identityStore,
      authStore,
      reactionStore,
      mediaTransfer,
      inboundDeps,
      outboxStore: this.outboxStore,
      groupStore: this.groupStore,
      groupReceiptStore: this.groupReceiptStore,
      ktGossip: this.ktGossip,
      ownSyncStore: this.ownSyncStore,
      deviceDirectory: this.deviceDirectory,
      messageChanges: this.messageChanges,
      sessionResetCooldown: this.sessionResetCooldown,
      clock: this.clock,
      getGroupSenderKeyService: () => this.groupSenderKeyService,
      encryptAndPost: (conversation, plaintext, opts) =>
        this.encryptAndPost(conversation, plaintext, opts),
      stampForMessage: (localMessageId, plaintext) =>
        this.outgoing.stampForMessage(localMessageId, plaintext),
      textPlaintext: (text, clientMessageId) =>
        this.outgoing.textPlaintext(text, clientMessageId),
      groupTextPlaintext: (text, clientMessageId) =>
        this.outgoing.groupTextPlaintext(text, clientMessageId),
      emitMessageRequestsChanged: () => this.emitMessageRequestsChanged(),
      getOnError: () => this.onError,
      getOnReactionApplied: () => this.onReactionApplied,
    };

    this.receiptRetry = createReceiptRetryService(factoryHost);
    this.sendRetry = createSendRetryService(factoryHost);
    (this.outgoing as unknown as { host: { sendRetry: SendRetryService | null } }).host.sendRetry =
      this.sendRetry;
    this.inbound = createInboundProcessor(factoryHost, this.receiptRetry);

    this.fetchAndAck = new SyncFetchAndAck({
      messagesApi,
      authStore,
      identityStore,
      inbound: this.inbound,
      groupStore: this.groupStore,
      clock: this.clock,
      getGroupSenderKeyService: () => this.groupSenderKeyService,
      getGroupSyncService: () => this.groupSyncService,
      isOutboundInFlight: () => this.outboundInFlight > 0,
      markPullDeferred: () => {
        this.pullDeferred = true;
      },
      consumePullDeferred: () => {
        if (!this.pullDeferred) return false;
        this.pullDeferred = false;
        return true;
      },
      isStopped: () => this.stopped,
      pullPending: () => this.pullPending(),
      flushDueAcks: () => this.ackBackoff.flushDue(),
    });

    this.receipts = new SyncReceiptsHelper({
      inbound: this.inbound,
      readSync: this.readSync,
      conversationStore,
      identityStore,
      groupStore: this.groupStore,
      groupReceiptStore: this.groupReceiptStore,
      clock: this.clock,
      sendGuard: this.sendGuard,
      readReceiptsEnabled: this.readReceiptsEnabled,
      getDisappearing: () => this.disappearing,
      getGroupSenderKeyService: () => this.groupSenderKeyService,
      onConversationRead: inboundDeps.onConversationRead,
      encryptAndPost: (conversation, plaintext, opts) =>
        this.encryptAndPost(conversation, plaintext, opts),
    });
  }

  setFirstContactConsentStore(store: IFirstContactConsentStore): void {
    this.firstContactConsentStore = store;
  }

  private async revokeFirstContactConsentForDevice(deviceId: string): Promise<void> {
    const convs = await this.conversationStore.listAll();
    for (const c of convs) {
      if (c.peerDeviceId === deviceId) {
        await this.firstContactConsentStore.revokeByPeer(c.peerUserId);
        continue;
      }
      const devs = await this.deviceDirectory?.sendableDevices(c.peerUserId).catch(() => null);
      if (devs?.some((d) => d.deviceId === deviceId)) {
        await this.firstContactConsentStore.revokeByPeer(c.peerUserId);
      }
    }
  }

  needsFirstContactConsent(conversationId: string): Promise<boolean> {
    return this.outgoing.needsFirstContactConsent(conversationId);
  }

  confirmFirstContactIdentified(conversationId: string): Promise<{ flushed: number; waiting: number }> {
    return this.outgoing.confirmFirstContactIdentified(conversationId);
  }

  needsIdentifiedDeliveryOptIn(conversationId: string): Promise<boolean> {
    return this.outgoing.needsIdentifiedDeliveryOptIn(conversationId);
  }

  setAllowIdentifiedDelivery(
    conversationId: string,
    allowed: boolean,
  ): Promise<{ flushed: number; waiting: number }> {
    return this.outgoing.setAllowIdentifiedDelivery(conversationId, allowed);
  }
  addPeerDeliveryKeyListener(fn: (deviceId: string) => void | Promise<unknown>): () => void { this.peerDeliveryKeyListeners.add(fn); return () => { this.peerDeliveryKeyListeners.delete(fn); }; }
  setControlOutboxFlusher(fn: ((deviceId?: string) => Promise<unknown>) | null): void {
    this.controlOutboxFlusher = fn;
  }
  setSealedSender(svc: SealedSenderService | null): void {
    this.sealedSender?.setOnPeerDeliveryKeyAvailable?.(null);
    this.sealedSender = svc;
    this.inbound.setSealedSender(svc);
    svc?.setOnPeerDeliveryKeyAvailable?.((deviceId) => {
      this.outgoing.resetPeerSealedBackoff(deviceId);
      void this.revokeFirstContactConsentForDevice(deviceId).catch(() => undefined);
      void this.flushWaitingForPeerKey(undefined, deviceId).catch(() => undefined);
      void this.controlOutboxFlusher?.(deviceId).catch(() => undefined);
      for (const l of this.peerDeliveryKeyListeners) void Promise.resolve(l(deviceId)).catch(() => undefined);
    });
  }

  setDisappearing(svc: DisappearingService | null): void {
    this.disappearing = svc;
    this.inbound.setDisappearing(svc);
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

  handleGroupMembershipChanged(payload: {
    groupId: string;
    change: string;
    actorUserId: string;
    subjectUserId?: string | null;
    at?: string | number;
  }): Promise<void> {
    return this.fetchAndAck.handleGroupMembershipChanged(payload);
  }

  catchUpAllGroups(): Promise<number> {
    return this.fetchAndAck.catchUpAllGroups();
  }

  catchUpGroupsOnOpen(): Promise<{ groupId: string; shared: number; requested: number }[]> {
    return this.fetchAndAck.catchUpGroupsOnOpen();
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

  onMessagesChanged(listener: MessageChangeListener): () => void {
    return this.messageChanges.subscribe(listener);
  }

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
    for (const listener of this.messageRequestListeners) {
      try {
        listener();
      } catch {
        /* isolate UI listener errors */
      }
    }
  }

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
    this.ackBackoff.start();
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

    this.transport.scheduleDeferredStartup();

    this.signalr.setPreKeysLowHandler(() => {
      const replenish =
        typeof this.signalService.handlePreKeysLow === "function"
          ? this.signalService.handlePreKeysLow()
          : this.signalService.replenishLocalPreKeysIfNeeded();
      void replenish.catch((e) => {
        if (isQuietDbCancel(e) || isDevicePendingError(e)) return;
        devWarn("[SyncService] PreKeysLow replenish failed", e instanceof Error ? e.message : e);
      });
    });
    this.signalr.setGroupMembershipChangedHandler((payload) => {
      void this.handleGroupMembershipChanged(payload).catch((e) => {
        if (isQuietDbCancel(e)) return;
        if (__DEV__) devWarn("[SyncService] group membership handler failed", e instanceof Error ? e.message : e);
      });
    });
    this.signalr.setSessionResetHandler((fromDeviceId) => {
      void this.handleSessionResetRequested(fromDeviceId);
    });
    void this.catchUpGroupsOnOpen().catch(() => undefined);
    this.signalr.setEnvelopeHandler(() => {
      this.transport.schedulePullPending();
    });
    this.signalr.setConnectionHandler((connected) => {
      const wasConnected = this.signalRConnected;
      this.signalRConnected = connected;
      if (!connected || !wasConnected) this.groupSyncService?.listSyncMarkers.noteConnection(connected); // 2A reconnect
      if (!this.started || !this.appInForeground) return;
      if (connected) {
        this.transport.stopPolling();
        this.transport.schedulePullPending();
        void this.receiptRetry?.flushDue();
        void this.sendRetry?.flushDue();
        this.flushConnectedQueues();
        void this.onSyncConnected?.();
      } else {
        this.transport.startPolling();
      }
    });

    await this.transport.applyTransportPolicy({ syncIfConnected: true });
    void this.disappearing?.start().catch(() => undefined);
    void this.readSync.start().catch(() => undefined);
    void this.ownSyncStore.prune(this.clock()).catch(() => undefined);
    void this.pullPending();
    void this.receiptRetry?.flushDue();
    void this.sendRetry?.flushDue();
    this.flushConnectedQueues();
    if (!this.peerSealedRetryTimer) {
      this.peerSealedRetryTimer = setInterval(() => {
        if (!this.started || !this.appInForeground) return;
        this.flushConnectedQueues();
      }, 30_000);
    }
  }

  private flushConnectedQueues(): void {
    void this.flushWaitingForPeerKey().catch(() => undefined);
    void this.flushWaitingForGroupKey().catch(() => undefined);
    void this.mediaTransfer?.flushWaitingAnonymousUploads?.().catch(() => undefined);
    void this.controlOutboxFlusher?.().catch(() => undefined);
  }

  whenStartupIdle(): Promise<void> {
    return this.transport.whenStartupIdle();
  }

  async stop(): Promise<void> {
    this.started = false;
    this.stopped = true;
    this.transport.cancelDeferredStartup();
    this.ackBackoff.stop();
    this.fetchAndAck.stop();
    this.disappearing?.stop();
    this.readSync.stop();
    if (this.peerSealedRetryTimer) {
      clearInterval(this.peerSealedRetryTimer);
      this.peerSealedRetryTimer = null;
    }
    this.transport.clearPullDebounce();
    this.transport.stopPolling();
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
    if (this.startInFlight) {
      await this.startInFlight.catch(() => undefined);
    }
    await this.pullChain.catch(() => undefined);
    await this.transport.waitForDeferredStartup();
    this.pullDeferred = false;
    await this.whenReceiptsFlushed().catch(() => undefined);
  }

  async pauseForBackground(): Promise<void> {
    this.appInForeground = false;
    this.transport.clearPullDebounce();
    this.fetchAndAck.clearRetryTimer();
    await this.transport.applyTransportPolicy();
  }

  async resumeFromForeground(): Promise<void> {
    if (!this.started) {
      this.appInForeground = true;
      return;
    }
    this.appInForeground = true;
    await this.transport.applyTransportPolicy({ syncIfConnected: true });
    void this.ackBackoff.flushDue();
    void this.pullPending();
    void this.receiptRetry?.flushDue();
    void this.sendRetry?.flushDue();
  }

  flushPendingAcks(): Promise<void> {
    return this.ackBackoff.flushDue();
  }

  async pullPending(): Promise<void> {
    const run = this.pullChain.then(() => this.fetchAndAck.pullPendingInner());
    this.pullChain = run.catch(() => {});
    return run;
  }

  listMessageRequests() {
    return this.inbound.listMessageRequests();
  }

  listMessageRequestMetadata() {
    return this.inbound.listMessageRequestMetadata();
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

  handleSessionResetRequested(fromDeviceId: string): Promise<void> {
    return this.outgoing.handleSessionResetRequested(fromDeviceId);
  }

  flushGroupOutbox(): Promise<void> {
    return this.outgoing.flushGroupOutbox();
  }

  flushWaitingAnonymousUploads(force = false): Promise<{ flushed: number; waiting: number }> {
    return this.mediaTransfer?.flushWaitingAnonymousUploads(force) ?? Promise.resolve({ flushed: 0, waiting: 0 });
  }
  flushWaitingForGroupKey(groupId?: string): Promise<{ flushed: number; waiting: number }> {
    return this.outgoing.flushWaitingForGroupKey(groupId);
  }

  flushWaitingForPeerKey(
    conversationId?: string,
    deviceId?: string,
    force = false,
  ): Promise<{ flushed: number; waiting: number }> {
    return this.outgoing.flushWaitingForPeerKey(conversationId, deviceId, force);
  }

  async sendOutgoing(conversationId: string, text: string): Promise<void> {
    const queued = await this.enqueueOutgoing(conversationId, text);
    await queued.delivered;
  }

  async enqueueOutgoing(conversationId: string, text: string): Promise<QueuedOutgoingSend> {
    let prepared: PreparedOutgoingText;
    try {
      this.sendGuard();
      assertMessageTextWithinLimit(text);
      const run = this.insertChain.then(() => this.outgoing.prepareOutgoingText(conversationId, text));
      this.insertChain = run.then(
        () => undefined,
        () => undefined,
      );
      prepared = await run;
    } catch (e) {
      throw markSendNotQueued(e);
    }
    const delivered = this.sendChain.then(() => this.outgoing.deliverOutgoingText(prepared));
    this.sendChain = delivered.catch(() => {});
    delivered.catch(() => undefined);
    return { localMessageId: prepared.id, clientMessageId: prepared.clientId, delivered };
  }

  async sendGroupOutgoing(groupId: string, text: string): Promise<void> {
    const queued = await this.enqueueGroupOutgoing(groupId, text);
    await queued.delivered;
  }

  async enqueueGroupOutgoing(groupId: string, text: string): Promise<QueuedOutgoingSend> {
    let prepared: PreparedOutgoingText;
    try {
      this.sendGuard();
      assertMessageTextWithinLimit(text);
      const run = this.insertChain.then(() => this.outgoing.prepareGroupOutgoingText(groupId, text));
      this.insertChain = run.then(
        () => undefined,
        () => undefined,
      );
      prepared = await run;
    } catch (e) {
      throw markSendNotQueued(e);
    }
    const delivered = this.sendChain.then(() => this.outgoing.deliverGroupOutgoingText(prepared));
    this.sendChain = delivered.catch(() => {});
    delivered.catch(() => undefined);
    return { localMessageId: prepared.id, clientMessageId: prepared.clientId, delivered };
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

  encryptAndPost(
    conversation: Conversation,
    plaintext: string,
    opts?: { background?: boolean; sentAt?: number },
  ): Promise<{ envelopeId: string }> {
    return this.outgoing.encryptAndPost(conversation, plaintext, opts);
  }

  markMessagesRead(conversationId: string, messages: readonly LocalMessage[]): Promise<number> {
    return this.receipts.markMessagesRead(conversationId, messages);
  }

  flushReadSync(): Promise<number> {
    return this.readSync.flush();
  }

  sendReaction(input: {
    conversationId: string;
    targetServerEnvelopeId: string;
    targetClientMessageId?: string;
    emoji: string;
    op: ReactionOp;
    groupId?: string;
  }): Promise<void> {
    return this.receipts.sendReaction(input);
  }

  sendGroupControl(
    groupId: string,
    event: "added" | "removed" | "left" | "renamed",
    opts?: { subjectUserId?: string; name?: string },
  ): Promise<void> {
    return this.receipts.sendGroupControl(groupId, event, opts);
  }

  markGroupMessagesRead(
    groupId: string,
    messages: { clientMessageId: string; senderUserId: string; senderDeviceId: string }[],
  ): Promise<void> {
    return this.receipts.markGroupMessagesRead(groupId, messages);
  }

  sendDirectReadReceipts(
    conversationId: string,
    clientMessageIds: readonly string[],
  ): Promise<boolean> {
    return this.receipts.sendDirectReadReceipts(conversationId, clientMessageIds);
  }

  getGroupReceiptAggregate(groupId: string, clientMessageId: string) {
    return this.receipts.getGroupReceiptAggregate(groupId, clientMessageId);
  }
  getGroupReceiptAggregates(groupId: string, clientMessageIds: readonly string[]) {
    return this.receipts.getGroupReceiptAggregates(groupId, clientMessageIds);
  }
}
