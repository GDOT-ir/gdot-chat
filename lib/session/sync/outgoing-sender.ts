import {
  GROUP_KEY_WAIT_UI_BOUND_MS,
  GroupDeliveryKeyPendingError,
} from "@/lib/session/group-sender-keys/delivery-key-rotation";
import type { MessagesApi } from "@/lib/api/messages-api";
import type { SignalService } from "@/lib/crypto/signal-service";
import { randomUUID } from "@/lib/crypto/random-id";
import { protocolAddressId, sessionStoreKey } from "@/lib/crypto/signal-address";
import type { IConversationStore } from "@/lib/db/conversation-store";
import { isQuietDbCancel } from "@/lib/db/db-errors";
import type { IGroupStore } from "@/lib/db/group-store";
import type { IIdentityStore } from "@/lib/db/identity-store";
import type { IMessageStore } from "@/lib/db/message-store";
import type { IOutboxStore, OutboxEntry } from "@/lib/db/outbox-store";
import type { ISessionStore } from "@/lib/db/session-store";
import type { Conversation, LocalMessage } from "@/lib/db/types";
import type { KtGossip } from "@/lib/identity/kt-verifier";
import type { IMediaBlobCache } from "@/lib/media/media-blob-cache";
import { ownCopyKind, serializeSentTranscript } from "@/lib/protocol/own-sync";
import {
  parseSignalPlaintext,
  serializeMediaPayload,
  serializeTextPayload,
  withExpiry,
  type KtGossipHead,
  type MediaPayload,
} from "@/lib/protocol/payload";
import type { DisappearingService } from "@/lib/session/disappearing/disappearing-service";
import type { GroupSenderKeyService } from "@/lib/session/group-sender-key-service";
import type { Clock } from "@/lib/session/inbound/constants";
import {
  OUTBOX_MAX_PER_CONVERSATION,
  OUTBOX_MAX_RESENDS,
  OUTBOX_TTL_MS,
} from "@/lib/session/outbox-constants";
import type { SealedSenderService } from "@/lib/session/sealed-sender-service";
import { isPermanentSendError, type SendRetryService } from "@/lib/session/send-retry";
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
  private waitingFlushInFlight: Promise<{ flushed: number; waiting: number }> | null = null;
  constructor(private readonly host: OutgoingSenderHost) {}

  async withDeliveryKey(plaintext: string): Promise<string> {
    const sealed = this.host.getSealedSender();
    if (!sealed?.isConfigured() || !plaintext.startsWith("{")) return plaintext;
    try {
      const obj = JSON.parse(plaintext) as Record<string, unknown>;
      if (obj && obj.v === 1 && !obj.dk) {
        obj.dk = await sealed.getOwnDeliveryKeyBase64();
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
      const sealed = this.host.getSealedSender();
      for (const target of targets) {
        const isPeer = target.userId === conversation.peerUserId;
        if (!isPeer && peerDelivered === 0) break;
        if (!isPeer && ownPlaintext === null) continue;
        let result: { envelopeId: string };
        try {
          const wirePlaintext = await this.withDeliveryKey(isPeer ? plaintext : ownPlaintext!);
          const payload = await this.host.signalService.encryptOutgoing(
            target.userId,
            target.deviceId,
            wirePlaintext,
          );
          const sealedRes = await sealed?.trySendSealedMessage({
            recipientUserId: payload.recipientUserId,
            recipientDeviceId: payload.recipientDeviceId,
            messageType: payload.messageType,
            ciphertextBase64: payload.ciphertextBase64,
          });
          result = sealedRes ?? await this.host.messagesApi.send({
            recipientUserId: payload.recipientUserId,
            recipientDeviceId: payload.recipientDeviceId,
            messageType: payload.messageType,
            ciphertextBase64: payload.ciphertextBase64,
          });
        } catch (e) {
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
        throw peerSkipped instanceof Error
          ? peerSkipped
          : new Error("None of this contact's devices can receive messages right now.");
      }
      return { envelopeId: primaryEnvelopeId };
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
          console.warn(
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
        const wireOwn = await this.withDeliveryKey(plaintext);
        const payload = await this.host.signalService.encryptOutgoing(local.userId, d.deviceId, wireOwn);
        const sealedOwn = await sealed?.trySendSealedMessage({
          recipientUserId: payload.recipientUserId,
          recipientDeviceId: payload.recipientDeviceId,
          messageType: payload.messageType,
          ciphertextBase64: payload.ciphertextBase64,
        });
        if (!sealedOwn) {
          await this.host.messagesApi.send({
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

  async handleSessionResetRequested(fromDeviceId: string): Promise<void> {
    const all = await this.host.conversationStore.listAll();
    const conversation = all.find((c) => c.peerDeviceId === fromDeviceId);
    if (!conversation) return;
    await this.host.sessionStore.delete(
      sessionStoreKey(conversation.peerUserId, conversation.peerDeviceId),
    );
    await this.host.sessionStore.delete(
      protocolAddressId(conversation.peerUserId, conversation.peerDeviceId),
    );
    await this.host.sessionStore.delete(`${conversation.peerUserId}.1`);
    await this.host.sessionStore.delete(conversation.peerUserId);
    if (__DEV__) {
      console.warn("[SyncService] cleared session after SessionResetRequested", fromDeviceId);
    }
    await this.resendUnreceiptedAfterSessionReset(conversation);
  }

  private async resendUnreceiptedAfterSessionReset(conversation: Conversation): Promise<void> {
    const now = this.host.clock();
    await this.host.outboxStore.purgeExpired(now);
    if (this.host.mediaBlobCache) {
      await this.host.mediaBlobCache.purgeExpired(now);
    }
    const pendingMeta = await this.host.outboxStore.listPendingMetadataForPeerDevice(
      conversation.peerDeviceId,
      now,
    );
    for (const meta of pendingMeta) {
      if (meta.resendCount >= OUTBOX_MAX_RESENDS) continue;
      try {
        const entry = await this.host.outboxStore.get(meta.clientMessageId);
        if (!entry) continue;
        const built = await this.buildResendPlaintext(conversation, entry, now);
        if (!built) continue;
        const plaintext = await this.stampForMessage(entry.localMessageId, built);
        await this.encryptAndPost(conversation, plaintext);
        await this.host.outboxStore.incrementResend(entry.clientMessageId, now);
        const local = await this.host.messageStore.getByClientId(entry.clientMessageId);
        if (local && local.status === "failed") {
          await this.host.messageStore.updateStatus(local.id, "sent");
        }
      } catch (e) {
        if (isQuietDbCancel(e)) continue;
        if (__DEV__) {
          console.warn(
            "[SyncService] outbox resend failed",
            meta.clientMessageId,
            e instanceof Error ? e.message : e,
          );
        }
      }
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
    descriptor = { ...descriptor, clientMessageId: entry.clientMessageId };

    const attachmentId = entry.mediaAttachmentId ?? descriptor.attachmentId;
    let serverOk = false;
    if (this.host.attachmentExists && attachmentId) {
      try {
        serverOk = await this.host.attachmentExists(attachmentId);
      } catch {
        serverOk = false;
      }
    }

    if (serverOk) {
      return serializeMediaPayload({ ...descriptor, attachmentId });
    }

    const blob =
      this.host.mediaBlobCache != null
        ? await this.host.mediaBlobCache.get(entry.clientMessageId, now)
        : null;

    if (blob && this.host.reuploadMediaBlob) {
      const fresh = await this.host.reuploadMediaBlob({
        conversation,
        clientMessageId: entry.clientMessageId,
        descriptor,
        ciphertext: blob.ciphertext,
      });
      const next = { ...fresh, clientMessageId: entry.clientMessageId };
      await this.host.outboxStore.upsertPending({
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

    return serializeMediaPayload(descriptor);
  }


  /**
   * SEC-89: flush durable 'waiting_for_group_key' group messages strictly in send order
   * once a valid rotated delivery key is available. Never downgrades to identified delivery.
   */
  async flushWaitingForGroupKey(targetGroupId?: string): Promise<{ flushed: number; waiting: number }> {
    if (this.waitingFlushInFlight) return this.waitingFlushInFlight;
    const run = (async () => {
      const gsk = this.host.getGroupSenderKeyService();
      if (!gsk || !this.host.outboxStore.listWaitingForGroupKey) {
        return { flushed: 0, waiting: 0 };
      }
      const now = this.host.clock();
      const sealed = this.host.getSealedSender();
      const groupIds = targetGroupId
        ? [targetGroupId]
        : (await this.host.outboxStore.listWaitingGroupKeyIds?.(now)) ?? [];
      let flushed = 0;
      let waiting = 0;

      for (const groupId of groupIds) {
        const entries = await this.host.outboxStore.listWaitingForGroupKey(groupId, now);
        if (entries.length === 0) continue;
        const clearedAt = sealed ? await sealed.getGroupDeliveryKeyClearedAt(groupId) : null;
        if (clearedAt !== null) {
          // Still waiting for a new key: if past fallback+grace bound, surface non-blocking UI state.
          if (now - clearedAt >= GROUP_KEY_WAIT_UI_BOUND_MS) {
            for (const entry of entries) {
              const local = await this.host.messageStore.getByClientId(entry.clientMessageId);
              if (local && local.status === "pending") {
                await this.host.messageStore.updateStatus(local.id, "waiting_for_group_key");
              }
            }
          }
          waiting += entries.length;
          continue;
        }
        for (const entry of entries) {
          // Re-check before every send in case another removal cleared the key mid-flush.
          if (sealed && (await sealed.getGroupDeliveryKeyClearedAt(groupId)) !== null) {
            waiting++;
            continue;
          }
          const local = await this.host.messageStore.getByClientId(entry.clientMessageId);
          if (!local || local.status === "sent" || local.status === "delivered" || local.status === "read") {
            await this.host.outboxStore.markReceipted(entry.clientMessageId, now);
            continue;
          }
          try {
            const body = this.groupTextPlaintext(entry.plaintext, entry.clientMessageId);
            await gsk.encryptAndSendGroupPlaintext(
              groupId,
              await this.stampForMessage(entry.localMessageId, body),
            );
            await this.host.outboxStore.markReceipted(entry.clientMessageId, now);
            await this.host.messageStore.updateStatus(local.id, "sent");
            flushed++;
          } catch (e) {
            if (e instanceof GroupDeliveryKeyPendingError) {
              const overBound = now - e.clearedAt >= GROUP_KEY_WAIT_UI_BOUND_MS;
              if (overBound && local.status === "pending") {
                await this.host.messageStore.updateStatus(local.id, "waiting_for_group_key");
              }
              waiting += entries.length - flushed;
              break;
            }
            if (isQuietDbCancel(e)) {
              waiting += entries.length - flushed;
              break;
            }
            // Keep queued to preserve ordering and prevent silent downgrade.
            waiting += entries.length - flushed;
            break;
          }
        }
      }
      return { flushed, waiting };
    })();
    this.waitingFlushInFlight = run;
    try {
      return await run;
    } finally {
      if (this.waitingFlushInFlight === run) this.waitingFlushInFlight = null;
    }
  }

  async flushGroupOutbox(): Promise<void> {
    const gsk = this.host.getGroupSenderKeyService();
    if (!gsk) return;
    const now = this.host.clock();
    await this.host.outboxStore.purgeExpired(now);
    if (this.host.mediaBlobCache) {
      await this.host.mediaBlobCache.purgeExpired(now);
    }
    const pendingMeta = await this.host.outboxStore.listPendingGroupMetadata(now);
    for (const meta of pendingMeta) {
      const groupId = meta.groupId;
      if (!groupId) continue;
      if (meta.resendCount >= OUTBOX_MAX_RESENDS) continue;
      try {
        const local = await this.host.messageStore.getByClientId(meta.clientMessageId);
        if (meta.payloadKind !== "media") {
          if (!local || local.status !== "failed") continue;
        } else if (local && local.status !== "failed" && this.host.attachmentExists) {
          const attId = meta.mediaAttachmentId;
          if (attId) {
            try {
              if (await this.host.attachmentExists(attId)) continue;
            } catch {
              /* treat as missing → resend */
            }
          }
        }
        const entry = await this.host.outboxStore.get(meta.clientMessageId);
        if (!entry) continue;
        const body =
          entry.payloadKind === "media"
            ? await this.buildGroupResendPlaintext(entry, now)
            : this.groupTextPlaintext(entry.plaintext, entry.clientMessageId);
        if (!body) continue;
        await gsk.encryptAndSendGroupPlaintext(
          groupId,
          await this.stampForMessage(entry.localMessageId, body),
        );
        await this.host.outboxStore.incrementResend(entry.clientMessageId, now);
        if (local && local.status === "failed") {
          await this.host.messageStore.updateStatus(local.id, "sent");
        }
      } catch (e) {
        if (isQuietDbCancel(e)) continue;
        if (__DEV__) {
          console.warn(
            "[SyncService] group outbox resend failed",
            meta.clientMessageId,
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
