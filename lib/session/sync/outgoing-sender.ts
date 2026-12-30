import { devWarn } from "@/lib/ui/logger";
import {
  GROUP_KEY_WAIT_UI_BOUND_MS,
  GroupDeliveryKeyPendingError,
} from "@/lib/session/group-sender-keys/delivery-key-rotation";
import type { MessagesApi } from "@/lib/api/messages-api";
import type { SignalService } from "@/lib/crypto/signal-service";
import { randomUUID } from "@/lib/crypto/random-id";
import type { IBlockedSenderStore } from "@/lib/db/blocked-sender-store";
import type { IConversationStore } from "@/lib/db/conversation-store";
import { isQuietDbCancel } from "@/lib/db/db-errors";
import type { IGroupStore } from "@/lib/db/group-store";
import type { IIdentityStore } from "@/lib/db/identity-store";
import type { IMessageStore } from "@/lib/db/message-store";
import type { IOutboxStore } from "@/lib/db/outbox-store";
import type { ISessionStore } from "@/lib/db/session-store";
import type { Conversation, LocalMessage } from "@/lib/db/types";
import type { KtGossip } from "@/lib/identity/kt-verifier";
import type { IMediaBlobCache } from "@/lib/media/media-blob-cache";
import { ownCopyKind, serializeSentTranscript } from "@/lib/protocol/own-sync";
import {
  serializeTextPayload,
  withExpiry,
  type KtGossipHead,
} from "@/lib/protocol/payload";
import type { DisappearingService } from "@/lib/session/disappearing/disappearing-service";
import type { GroupSenderKeyService } from "@/lib/session/group-sender-key-service";
import type { Clock } from "@/lib/session/inbound/constants";
import {
  OUTBOX_MAX_PER_CONVERSATION,
  OUTBOX_TTL_MS,
} from "@/lib/session/outbox-constants";
import {
  PeerSealedDeliveryPendingError,
  type SealedSenderService,
} from "@/lib/session/sealed-sender-service";
import {
  flushGroupOutboxImpl,
  handleSessionResetRequestedImpl,
  type OutboxResenderHost,
} from "./outbox-resender";
import {
  PeerSealedQueueManager,
  sendOneToOneMessage,
  type PeerQueueHost,
} from "./sealed-delivery-queue";
import { isPermanentSendError, type SendRetryService } from "@/lib/session/send-retry";
import type { IFirstContactConsentStore } from "@/lib/session/sealed-sender/first-contact-consent";
import {
  isSkippableDeviceError,
  type FanOutDevice,
  type PreparedOutgoingText,
  type SyncServiceDeviceDirectory,
  type SyncServiceInboundDeps,
} from "./types";

export interface OutgoingSenderHost {
  messagesApi: MessagesApi;
  signalService: SignalService;
  messageStore: IMessageStore;
  conversationStore: IConversationStore;
  identityStore: IIdentityStore;
  sessionStore: ISessionStore;
  outboxStore: IOutboxStore;
  sendRetry: SendRetryService | null;
  deviceDirectory: SyncServiceDeviceDirectory | null;
  mediaBlobCache: IMediaBlobCache | null;
  reuploadMediaBlob: SyncServiceInboundDeps["reuploadMediaBlob"] | null;
  attachmentExists: SyncServiceInboundDeps["attachmentExists"] | null;
  groupStore: IGroupStore | null;
  blockedSenderStore?: IBlockedSenderStore | null;
  getFirstContactConsentStore?: () => IFirstContactConsentStore | null;
  ktGossip: KtGossip | null;
  clock: Clock;
  backgroundSends: Set<Promise<unknown>>;
  getGroupSenderKeyService: () => GroupSenderKeyService | null;
  getDisappearing: () => DisappearingService | null;
  getSealedSender: () => SealedSenderService | null;
  incOutboundInFlight: () => void;
  decOutboundInFlight: () => void;
}

/**
 * Handles 1:1 and group encryption, fan-out to verified peer + own devices,
 * optimistic insert/deliver helpers, outbox resends, and session resets.
 */
export class SyncOutgoingSender {
  private readonly peerQueue = new PeerSealedQueueManager();
  constructor(private readonly host: OutgoingSenderHost) {}

  async withDeliveryKey(
    plaintext: string,
    target?: { userId: string; deviceId: string },
  ): Promise<string> {
    const sealed = this.host.getSealedSender();
    if (!sealed?.isConfigured() || !plaintext.startsWith("{")) return plaintext;
    if (target && this.host.blockedSenderStore) {
      const blocked = await this.host.blockedSenderStore.isBlocked({
        senderUserId: target.userId,
        senderDeviceId: target.deviceId,
      });
      if (blocked) return plaintext;
    }
    try {
      const obj = JSON.parse(plaintext) as Record<string, unknown>;
      if (obj && obj.v === 1 && !obj.dk) {
        obj.dk = await sealed.getOwnDeliveryKeyBase64();
        obj.dkt = this.host.clock();
        return JSON.stringify(obj);
      }
    } catch {}
    return plaintext;
  }

  async stampForMessage(localMessageId: string, plaintext: string): Promise<string> {
    const disappearing = this.host.getDisappearing();
    if (!disappearing) return plaintext;
    return withExpiry(plaintext, await disappearing.ttlOfMessage(localMessageId));
  }

  textPlaintext(text: string, clientMessageId?: string): string {
    return serializeTextPayload(text, clientMessageId, this.ktGossipHead());
  }

  groupTextPlaintext(text: string, clientMessageId?: string): string {
    return serializeTextPayload(text, clientMessageId, this.ktGossipHead());
  }

  private ktGossipHead(): KtGossipHead | undefined {
    try {
      return this.host.ktGossip?.outgoing();
    } catch {
      return undefined;
    }
  }

  encryptAndPost(
    conversation: Conversation,
    plaintext: string,
    opts?: { background?: boolean; sentAt?: number },
  ): Promise<{ envelopeId: string }> {
    const run = this.encryptAndPostNow(conversation, plaintext, opts);
    if (opts?.background) {
      this.host.backgroundSends.add(run);
      void run
        .catch(() => undefined)
        .finally(() => {
          this.host.backgroundSends.delete(run);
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
    if (userSend) this.host.incOutboundInFlight();
    try {
      const targets = await this.resolveFanOutTargets(conversation);
      const copy = ownCopyKind(plaintext);
      const ownPlaintext =
        copy === "transcript"
          ? serializeSentTranscript({
              to: conversation.peerUserId,
              ts: opts?.sentAt ?? this.host.clock(),
              inner: plaintext,
            })
          : copy === "as_is"
            ? plaintext
            : null;
      let primaryEnvelopeId = "";
      let peerDelivered = 0;
      let peerSkipped: unknown = null;
      let peerPending: PeerSealedDeliveryPendingError | null = null;
      const sealed = this.host.getSealedSender();
      const consentStore = this.host.getFirstContactConsentStore?.() ?? null;
      // SEC-102: Acquire synchronous in-flight lease BEFORE awaiting isConsented so two
      // concurrent sends for the same conversation can never both read one-shot consent as true.
      let consentClaimed = consentStore ? consentStore.tryClaim(conversation.id) : false;
      let consentedFirstContact = false;
      let usedFirstContactConsent = false;
      try {
        if (consentClaimed && consentStore) {
          consentedFirstContact = await consentStore.isConsented(conversation.id);
          if (!consentedFirstContact) {
            consentStore.releaseClaim(conversation.id);
            consentClaimed = false;
          }
        }
        for (const target of targets) {
          const isPeer = target.userId === conversation.peerUserId;
          if (!isPeer && peerDelivered === 0) break;
          if (!isPeer && ownPlaintext === null) continue;
          let result: { envelopeId: string };
          try {
            const wirePlaintext = await this.withDeliveryKey(isPeer ? plaintext : ownPlaintext!, target);
            const payload = await this.host.signalService.encryptOutgoing(
              target.userId,
              target.deviceId,
              wirePlaintext,
            );
            result = await sendOneToOneMessage({
              sealed,
              messagesApi: this.host.messagesApi,
              recipientUserId: payload.recipientUserId,
              recipientDeviceId: payload.recipientDeviceId,
              messageType: payload.messageType,
              ciphertextBase64: payload.ciphertextBase64,
              allowConsentedFirstContact: isPeer && consentedFirstContact,
              allowIdentifiedDelivery: isPeer && conversation.allowIdentifiedDelivery === true,
              onFirstContactConsentUsed: () => {
                usedFirstContactConsent = true;
              },
            });
          } catch (e) {
            if (e instanceof PeerSealedDeliveryPendingError) {
              if (isPeer) peerPending = e;
              continue;
            }
            if (isSkippableDeviceError(e)) {
              if (isPeer) peerSkipped = e;
              continue;
            }
            if (!isPeer && peerDelivered > 0) continue;
            throw e;
          }
          if (isPeer) peerDelivered++;
          if (isPeer && target.deviceId === conversation.peerDeviceId) {
            primaryEnvelopeId = result.envelopeId;
          } else if (!primaryEnvelopeId) {
            primaryEnvelopeId = result.envelopeId;
          }
        }
        if (peerDelivered === 0) {
          if (peerPending) throw peerPending;
          throw peerSkipped instanceof Error
            ? peerSkipped
            : new Error("None of this contact's devices can receive messages right now.");
        }
        // SEC-99 (Option A): strict one-shot consent — consume immediately once the first
        // identified message is accepted by the server so follow-up messages wait for dk.
        if (usedFirstContactConsent && consentStore) {
          await consentStore.revokeByConversation(conversation.id);
        }
        return { envelopeId: primaryEnvelopeId };
      } finally {
        if (consentClaimed && consentStore) {
          consentStore.releaseClaim(conversation.id);
        }
      }
    } finally {
      if (userSend) this.host.decOutboundInFlight();
    }
  }

  private async resolveFanOutTargets(conversation: Conversation): Promise<FanOutDevice[]> {
    const byDevice = new Map<string, FanOutDevice>();
    if (!this.host.deviceDirectory) {
      byDevice.set(conversation.peerDeviceId, {
        userId: conversation.peerUserId,
        deviceId: conversation.peerDeviceId,
      });
      return [...byDevice.values()];
    }

    const peerDevices = await this.host.deviceDirectory.sendableDevices(conversation.peerUserId);
    const ordered = [
      ...peerDevices.filter((d) => d.deviceId === conversation.peerDeviceId),
      ...peerDevices.filter((d) => d.deviceId !== conversation.peerDeviceId),
    ];
    for (const d of ordered) {
      byDevice.set(d.deviceId, { userId: conversation.peerUserId, deviceId: d.deviceId });
    }
    if (byDevice.size === 0) {
      throw new Error("This contact has no verified device that can receive messages right now.");
    }

    const local = await this.host.identityStore.getLocalIdentity();
    if (local) {
      try {
        const own = await this.host.deviceDirectory.sendableDevices(local.userId);
        for (const d of own) {
          if (d.deviceId === local.deviceId) continue;
          byDevice.set(d.deviceId, { userId: local.userId, deviceId: d.deviceId });
        }
      } catch (e) {
        if (__DEV__) {
          devWarn(
            "[SyncService] own verified devices unavailable",
            e instanceof Error ? e.message : e,
          );
        }
      }
    }

    return [...byDevice.values()];
  }

  async postToOwnDevices(plaintext: string): Promise<number> {
    const local = await this.host.identityStore.getLocalIdentity();
    if (!local || !this.host.deviceDirectory) return 0;
    const devices = (await this.host.deviceDirectory.sendableDevices(local.userId)).filter(
      (d) => d.deviceId !== local.deviceId,
    );
    const sealed = this.host.getSealedSender();
    let sent = 0;
    let failure: unknown = null;
    for (const d of devices) {
      try {
        const wireOwn = await this.withDeliveryKey(plaintext, { userId: local.userId, deviceId: d.deviceId });
        const payload = await this.host.signalService.encryptOutgoing(local.userId, d.deviceId, wireOwn);
        await sendOneToOneMessage({
          sealed,
          messagesApi: this.host.messagesApi,
          recipientUserId: payload.recipientUserId,
          recipientDeviceId: payload.recipientDeviceId,
          messageType: payload.messageType,
          ciphertextBase64: payload.ciphertextBase64,
        });
        sent++;
      } catch (e) {
        if (e instanceof PeerSealedDeliveryPendingError) continue;
        if (isSkippableDeviceError(e)) continue;
        failure = e;
      }
    }
    if (failure) throw failure;
    return sent;
  }

  private resenderHost(): OutboxResenderHost {
    return {
      clock: this.host.clock,
      conversationStore: this.host.conversationStore,
      sessionStore: this.host.sessionStore,
      outboxStore: this.host.outboxStore,
      messageStore: this.host.messageStore,
      mediaBlobCache: this.host.mediaBlobCache,
      reuploadMediaBlob: this.host.reuploadMediaBlob,
      attachmentExists: this.host.attachmentExists,
      getSealedSender: () => this.host.getSealedSender(),
      getGroupSenderKeyService: () => this.host.getGroupSenderKeyService(),
      textPlaintext: (text, cid) => this.textPlaintext(text, cid),
      groupTextPlaintext: (text, cid) => this.groupTextPlaintext(text, cid),
      stampForMessage: (id, pt) => this.stampForMessage(id, pt),
      encryptAndPost: (conv, pt) => this.encryptAndPost(conv, pt),
    };
  }

  handleSessionResetRequested(fromDeviceId: string): Promise<void> {
    return handleSessionResetRequestedImpl(this.resenderHost(), fromDeviceId);
  }

  private peerQueueHost(): PeerQueueHost {
    return {
      clock: this.host.clock,
      outboxStore: this.host.outboxStore,
      messageStore: this.host.messageStore,
      conversationStore: this.host.conversationStore,
      sendRetry: this.host.sendRetry,
      getSealedSender: () => this.host.getSealedSender(),
      getDisappearing: () => this.host.getDisappearing(),
      textPlaintext: (text, cid) => this.textPlaintext(text, cid),
      encryptAndPost: (conv, pt, opts) => this.encryptAndPost(conv, pt, opts),
    };
  }

  resetPeerSealedBackoff(deviceId: string): void {
    this.peerQueue.resetBackoffForDevice(deviceId);
  }

  /**
   * SEC-95: true when a 1:1 peer is contacts-only (allowUnidentifiedFromAnyone === false),
   * we hold no delivery key (dk) for any of their verified devices, and the user has not
   * yet confirmed the non-anonymous first message for this conversation.
   */
  async needsFirstContactConsent(conversationId: string): Promise<boolean> {
    const sealed = this.host.getSealedSender();
    if (!sealed?.isConfigured()) return false;
    const conv = await this.host.conversationStore.getById(conversationId);
    if (!conv) return false;
    if (await this.host.getFirstContactConsentStore?.()?.isConsented(conversationId)) return false;
    const targets = (await this.resolveFanOutTargets(conv)).filter((t) => t.userId === conv.peerUserId);
    if (targets.length === 0) return false;
    let caps: Map<string, { sealedSenderSupported: boolean; allowUnidentifiedFromAnyone: boolean }> | null = null;
    try {
      caps = await sealed.refreshUserCapabilities(conv.peerUserId);
    } catch {
      return false;
    }
    let sawContactsOnly = false;
    for (const t of targets) {
      const cap = caps?.get(t.deviceId);
      if (!cap || !cap.sealedSenderSupported) continue;
      if (cap.allowUnidentifiedFromAnyone) return false;
      const dk = await sealed.getPeerDeliveryKey(t.deviceId);
      if (dk) return false;
      sawContactsOnly = true;
    }
    return sawContactsOnly;
  }

  async confirmFirstContactIdentified(conversationId: string): Promise<{ flushed: number; waiting: number }> {
    const conv = await this.host.conversationStore.getById(conversationId);
    if (!conv) return { flushed: 0, waiting: 0 };
    const store = this.host.getFirstContactConsentStore?.();
    if (store) {
      await store.grant(conversationId, conv.peerUserId, this.host.clock());
    }
    this.resetPeerSealedBackoff(conv.peerDeviceId);
    return this.flushWaitingForPeerKey(conversationId, undefined, true);
  }

  /**
   * FEAT-46 (Option A): true when sealed sender is configured, the user has NOT opted in
   * to identified delivery for this conversation, and the peer advertises no sealed sender support.
   */
  async needsIdentifiedDeliveryOptIn(conversationId: string): Promise<boolean> {
    const sealed = this.host.getSealedSender();
    if (!sealed?.isConfigured()) return false;
    const conv = await this.host.conversationStore.getById(conversationId);
    if (!conv || conv.allowIdentifiedDelivery === true) return false;
    const targets = (await this.resolveFanOutTargets(conv)).filter((t) => t.userId === conv.peerUserId);
    if (targets.length === 0) return false;
    let caps: Map<string, { sealedSenderSupported: boolean; allowUnidentifiedFromAnyone: boolean }> | null = null;
    try {
      caps = await sealed.refreshUserCapabilities(conv.peerUserId);
    } catch {
      return false;
    }
    let sawUnsupported = false;
    for (const t of targets) {
      const cap = caps?.get(t.deviceId);
      if (!cap) continue;
      if (cap.sealedSenderSupported) return false;
      sawUnsupported = true;
    }
    return sawUnsupported;
  }

  /**
   * FEAT-46 (Option A): persist per-conversation identified-delivery opt-in and immediately
   * drain any waiting_for_peer_key messages when turned on.
   */
  async setAllowIdentifiedDelivery(
    conversationId: string,
    allowed: boolean,
  ): Promise<{ flushed: number; waiting: number }> {
    const conv = await this.host.conversationStore.getById(conversationId);
    if (!conv) return { flushed: 0, waiting: 0 };
    if (typeof this.host.conversationStore.setAllowIdentifiedDelivery === "function") {
      await this.host.conversationStore.setAllowIdentifiedDelivery(conversationId, allowed);
    } else {
      await this.host.conversationStore.upsert({ ...conv, allowIdentifiedDelivery: allowed });
    }
    if (allowed) {
      this.resetPeerSealedBackoff(conv.peerDeviceId);
      return this.flushWaitingForPeerKey(conversationId, undefined, true);
    }
    return { flushed: 0, waiting: 0 };
  }
  flushWaitingForPeerKey(
    conversationId?: string,
    deviceId?: string,
    force = false,
  ): Promise<{ flushed: number; waiting: number }> {
    return this.peerQueue.flushWaiting(this.peerQueueHost(), conversationId, { force, deviceId });
  }

  /**
   * SEC-89: flush durable 'waiting_for_group_key' group messages strictly in send order
   * once a valid rotated delivery key is available. Never downgrades to identified delivery.
   */
  flushWaitingForGroupKey(targetGroupId?: string): Promise<{ flushed: number; waiting: number }> {
    return this.peerQueue.flushWaitingForGroupKey(
      {
        clock: this.host.clock,
        outboxStore: this.host.outboxStore,
        messageStore: this.host.messageStore,
        getGroupSenderKeyService: () => this.host.getGroupSenderKeyService(),
        getSealedSender: () => this.host.getSealedSender(),
        getDisappearing: () => this.host.getDisappearing(),
        groupTextPlaintext: (text, cid) => this.groupTextPlaintext(text, cid),
      },
      targetGroupId,
    );
  }

  flushGroupOutbox(): Promise<void> {
    return flushGroupOutboxImpl(this.resenderHost());
  }

  async prepareOutgoingText(conversationId: string, text: string): Promise<PreparedOutgoingText> {
    const conversation = await this.host.conversationStore.getById(conversationId);
    if (!conversation) throw new Error("Conversation not found");

    const local = await this.host.identityStore.getLocalIdentity();
    const deviceId = local?.deviceId ?? "local-device";
    const clientId = randomUUID();
    const id = randomUUID();
    const createdAt = this.host.clock();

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
    await this.host.messageStore.insert(optimistic);
    if (this.host.sendRetry) {
      await this.host.sendRetry.stageOutgoing({
        clientMessageId: clientId,
        localMessageId: id,
        conversationId,
        plaintext: text,
        createdAt,
        nextAttemptAt: createdAt,
      });
    }
    const disappearing = this.host.getDisappearing();
    const ttlSec = (await disappearing?.ttlFor(conversationId)) ?? 0;
    await disappearing?.trackOutgoing({ id, conversationId, isGroup: false }, ttlSec, createdAt);
    return { conversationId, text, id, clientId, createdAt, ttlSec };
  }

  async deliverOutgoingText(p: PreparedOutgoingText): Promise<void> {
    const { conversationId, text, id, clientId, createdAt, ttlSec } = p;
    try {
      const conversation = await this.host.conversationStore.getById(conversationId);
      if (!conversation) throw new Error("Conversation not found");
      // SEC-91: keep strict FIFO ordering when earlier 1:1 messages are already waiting for sealed delivery.
      const sealed = this.host.getSealedSender();
      if (sealed?.isConfigured() && this.host.outboxStore.listWaitingForPeerKey) {
        const queued = await this.host.outboxStore.listWaitingForPeerKey(conversationId, this.host.clock());
        if (queued.length > 0) {
          throw new PeerSealedDeliveryPendingError(
            "capability_unavailable",
            conversation.peerUserId,
            conversation.peerDeviceId,
            "Earlier messages in this chat are waiting for secure delivery; preserving order.",
          );
        }
      }
      const result = await this.encryptAndPost(
        conversation,
        withExpiry(this.textPlaintext(text, clientId), ttlSec),
        { sentAt: createdAt },
      );
      await this.host.messageStore.updateServerEnvelopeId(id, result.envelopeId);
      await this.host.messageStore.updateStatus(id, "sent");
      await this.host.sendRetry?.markDelivered(clientId);
      const rawPreview = text.slice(0, 120);
      const disappearing = this.host.getDisappearing();
      const storedPreview = ttlSec > 0 && disappearing
        ? await disappearing.sealPreviewIfExpiring(conversationId, rawPreview, id)
        : rawPreview;
      await this.host.conversationStore.upsert({
        ...conversation,
        lastMessagePreview: storedPreview,
        lastMessageAt: createdAt,
      });
      await this.host.outboxStore.upsertPending({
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
      await this.host.outboxStore.trimConversation(conversationId, OUTBOX_MAX_PER_CONVERSATION);
    } catch (e) {
      if (e instanceof PeerSealedDeliveryPendingError) {
        const conversation = await this.host.conversationStore.getById(conversationId);
        if (conversation) {
          await this.peerQueue.enqueueWaiting(this.peerQueueHost(), {
            conversation,
            id,
            clientId,
            text,
            createdAt,
            ttlSec,
            error: e,
          });
          return;
        }
      }
      await this.handleDeliveryFailure(id, clientId, conversationId, text, e,
        "Message could not be delivered. Check connection and try again.");
    }
  }

  async prepareGroupOutgoingText(groupId: string, text: string): Promise<PreparedOutgoingText> {
    const gsk = this.host.getGroupSenderKeyService();
    if (!gsk) throw new Error("Group crypto not ready");
    const group = await this.host.groupStore?.getGroup(groupId);
    if (!group) throw new Error("Group not found");

    const local = await this.host.identityStore.getLocalIdentity();
    const deviceId = local?.deviceId ?? "local-device";
    if (local) gsk.setLocalIdentity(local.userId, local.deviceId);
    const clientId = randomUUID();
    const id = randomUUID();
    const createdAt = this.host.clock();

    await this.host.messageStore.insert({
      id,
      clientId,
      conversationId: groupId,
      direction: "outgoing" as const,
      kind: "text" as const,
      plaintext: text,
      status: "pending" as const,
      senderDeviceId: deviceId,
      createdAt,
    });
    if (this.host.sendRetry) {
      await this.host.sendRetry.stageOutgoing({
        clientMessageId: clientId,
        localMessageId: id,
        conversationId: groupId,
        plaintext: text,
        createdAt,
        nextAttemptAt: createdAt,
      });
    }
    const disappearing = this.host.getDisappearing();
    const ttlSec = (await disappearing?.ttlFor(groupId)) ?? 0;
    await disappearing?.trackOutgoing({ id, conversationId: groupId, isGroup: true }, ttlSec, createdAt);
    return { conversationId: groupId, text, id, clientId, createdAt, ttlSec };
  }

  async deliverGroupOutgoingText(p: PreparedOutgoingText): Promise<void> {
    const { conversationId: groupId, text, id, clientId, createdAt, ttlSec } = p;
    try {
      const gsk = this.host.getGroupSenderKeyService();
      if (!gsk) throw new Error("Group crypto not ready");
      const result = await gsk.encryptAndSendGroupText(
        groupId,
        withExpiry(this.groupTextPlaintext(text, clientId), ttlSec),
      );
      const envelopeId = result.envelopeIds[0] ?? clientId;
      await this.host.messageStore.updateServerEnvelopeId(id, envelopeId);
      await this.host.messageStore.updateStatus(id, "sent");
      await this.host.sendRetry?.markDelivered(clientId);
      const rawGroupPreview = text.slice(0, 120);
      const disappearing = this.host.getDisappearing();
      const storedGroupPreview = ttlSec > 0 && disappearing
        ? await disappearing.sealPreviewIfExpiring(groupId, rawGroupPreview, id)
        : rawGroupPreview;
      await this.host.groupStore?.touchPreview(groupId, storedGroupPreview, createdAt);
      await this.host.outboxStore.upsertPending({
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
      await this.host.outboxStore.trimConversation(groupId, OUTBOX_MAX_PER_CONVERSATION);
    } catch (e) {
      if (e instanceof GroupDeliveryKeyPendingError) {
        // SEC-89: hold durably in SQLCipher outbox until a valid rotated group delivery key arrives.
        const now = this.host.clock();
        const overBound = now - e.clearedAt >= GROUP_KEY_WAIT_UI_BOUND_MS;
        await this.host.outboxStore.upsertPending({
          clientMessageId: clientId,
          localMessageId: id,
          conversationId: groupId,
          peerUserId: "group",
          peerDeviceId: "group",
          plaintext: text,
          payloadKind: "text",
          groupId,
          status: "waiting_for_group_key",
          createdAt,
          expiresAt: createdAt + OUTBOX_TTL_MS,
        });
        await this.host.outboxStore.trimConversation(groupId, OUTBOX_MAX_PER_CONVERSATION);
        await this.host.sendRetry?.markDelivered(clientId);
        await this.host.messageStore.updateStatus(id, overBound ? "waiting_for_group_key" : "pending");
        const rawGroupPreview = text.slice(0, 120);
        await this.host.groupStore?.touchPreview(groupId, rawGroupPreview, createdAt);
        return;
      }
      await this.handleDeliveryFailure(id, clientId, groupId, text, e,
        "Group message could not be delivered. Check connection and try again.");
    }
  }

  private async handleDeliveryFailure(
    id: string,
    clientId: string,
    conversationId: string,
    text: string,
    e: unknown,
    fallbackMsg: string,
  ): Promise<void> {
    this.host.sendRetry?.releaseInFlight(clientId);
    if (isQuietDbCancel(e)) {
      if (this.host.sendRetry) {
        try {
          const now = this.host.clock();
          await this.host.sendRetry.enqueueFailed({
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
    await this.host.messageStore.updateStatus(id, "failed");
    if (isPermanentSendError(e)) {
      await this.host.sendRetry?.markDelivered(clientId);
      throw e instanceof Error ? e : new Error(fallbackMsg);
    }
    if (this.host.sendRetry) {
      const now = this.host.clock();
      await this.host.sendRetry.enqueueFailed({
        clientMessageId: clientId,
        localMessageId: id,
        conversationId,
        plaintext: text,
        createdAt: now,
        nextAttemptAt: now,
      });
      void this.host.sendRetry.flushDue();
    }
    throw e instanceof Error ? e : new Error(fallbackMsg);
  }
}
