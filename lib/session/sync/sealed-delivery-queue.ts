/**
 * SEC-91: strict sealed delivery helper and durable 'waiting_for_peer_key' queue for 1:1 chats
 * (plus own/linked-device sync). Reuses migration 042's message_outbox.status column.
 *
 * When sealed sender is configured, a 1:1 or own-device message is NEVER downgraded to
 * identified delivery (messagesApi.send). Identified send is only reachable when sealed
 * sender is explicitly unconfigured/disabled by user or server settings.
 */
import type { MessagesApi } from "@/lib/api/messages-api";
import type { IMessageStore } from "@/lib/db/message-store";
import type { Conversation } from "@/lib/db/types";
import type { IOutboxStore } from "@/lib/db/outbox-store";
import { withExpiry } from "@/lib/protocol/payload";
import type { DisappearingService } from "@/lib/session/disappearing/disappearing-service";
import type { Clock } from "@/lib/session/inbound/constants";
import { OUTBOX_MAX_PER_CONVERSATION, OUTBOX_TTL_MS } from "@/lib/session/outbox-constants";
import {
  GroupDeliveryKeyPendingError,
  GROUP_KEY_WAIT_UI_BOUND_MS,
} from "@/lib/session/group-sender-keys/delivery-key-rotation";
import type { GroupSenderKeyService } from "@/lib/session/group-sender-key-service";
import {
  PeerSealedDeliveryPendingError,
  type SealedSenderService,
} from "@/lib/session/sealed-sender-service";
import type { SendRetryService } from "@/lib/session/send-retry";
import { isQuietDbCancel } from "@/lib/db/db-errors";

export const PEER_KEY_BACKOFF_BASE_MS = 10_000;
export const PEER_KEY_BACKOFF_MAX_MS = 5 * 60 * 1000;
/** Matches SEC-89 UI bound (5 min fallback + 2 min grace) for transient failures. */
export const PEER_KEY_UI_BOUND_MS = 7 * 60 * 1000;

export type SendOneToOneArgs = {
  sealed: SealedSenderService | null;
  messagesApi: MessagesApi;
  recipientUserId: string;
  recipientDeviceId: string;
  messageType: number;
  ciphertextBase64: string;
  /**
   * SEC-95: true ONLY when the user explicitly confirmed the first-contact
   * non-anonymous message notice for this conversation. Never set for control
   * messages (SEC-93), group sends, or media uploads.
   */
  allowConsentedFirstContact?: boolean;
  /**
   * FEAT-46 (Option A): true ONLY when the user explicitly turned on per-chat identified
   * delivery in chat settings for a peer whose device advertises sealedSenderSupported = false.
   * Never set for control messages (SEC-93), group sends, or media uploads.
   */
  allowIdentifiedDelivery?: boolean;
  /**
   * SEC-99 (Option A): invoked immediately after an identified first-contact send is
   * accepted by the server so the caller can enforce strict one-shot consent.
   */
  onFirstContactConsentUsed?: () => void;
};

/**
 * Send one encrypted payload either strictly sealed (when sealed sender is configured)
 * or identified ONLY when sealed sender is explicitly unconfigured/disabled.
 */
export async function sendOneToOneMessage(args: SendOneToOneArgs): Promise<{ envelopeId: string }> {
  const {
    sealed,
    messagesApi,
    recipientUserId,
    recipientDeviceId,
    messageType,
    ciphertextBase64,
    allowConsentedFirstContact,
    allowIdentifiedDelivery,
  } = args;
  if (sealed?.isConfigured()) {
    try {
      const res = await sealed.sendSealedMessageOrThrow({
        recipientUserId,
        recipientDeviceId,
        messageType,
        ciphertextBase64,
      });
      if (res) return res;
      throw new PeerSealedDeliveryPendingError(
        "capability_unavailable",
        recipientUserId,
        recipientDeviceId,
        "Sealed sender returned empty result; refusing identified downgrade.",
      );
    } catch (e) {
      if (
        allowConsentedFirstContact === true &&
        e instanceof PeerSealedDeliveryPendingError &&
        e.reason === "missing_key_closed"
      ) {
        // sealed-fallback-allow: user-consented-first-contact
        const sent = await messagesApi.send({
          recipientUserId,
          recipientDeviceId,
          messageType,
          ciphertextBase64,
        });
        args.onFirstContactConsentUsed?.();
        return sent;
      }
      if (
        allowIdentifiedDelivery === true &&
        e instanceof PeerSealedDeliveryPendingError &&
        e.reason === "unsupported"
      ) {
        // sealed-fallback-allow: user-opted-in-identified-chat
        return messagesApi.send({
          recipientUserId,
          recipientDeviceId,
          messageType,
          ciphertextBase64,
        });
      }
      throw e;
    }
  }
  // sealed-fallback-allow: user-chosen-identified
  return messagesApi.send({
    recipientUserId,
    recipientDeviceId,
    messageType,
    ciphertextBase64,
  });
}

export type GroupQueueHost = {
  clock: Clock;
  outboxStore: IOutboxStore;
  messageStore: IMessageStore;
  getGroupSenderKeyService: () => GroupSenderKeyService | null;
  getSealedSender: () => SealedSenderService | null;
  getDisappearing: () => DisappearingService | null;
  groupTextPlaintext: (text: string, clientMessageId?: string) => string;
};

export type PeerQueueHost = {
  clock: Clock;
  outboxStore: IOutboxStore;
  messageStore: IMessageStore;
  conversationStore: {
    getById(id: string): Promise<Conversation | null>;
    upsert(conversation: Conversation): Promise<void>;
  };
  sendRetry: SendRetryService | null;
  getSealedSender: () => SealedSenderService | null;
  getDisappearing: () => DisappearingService | null;
  textPlaintext: (text: string, clientMessageId?: string) => string;
  encryptAndPost: (
    conversation: Conversation,
    plaintext: string,
    opts?: { sentAt?: number },
  ) => Promise<{ envelopeId: string }>;
};

type BackoffState = { attempts: number; nextRetryAt: number };

export class PeerSealedQueueManager {
  private readonly backoffByConv = new Map<string, BackoffState>();
  private readonly groupBackoffById = new Map<string, BackoffState>();
  private readonly deviceToConv = new Map<string, string>();
  private flushInFlight: Promise<{ flushed: number; waiting: number }> | null = null;
  private pendingFlush = false;
  private pendingFlushAll = false;
  private pendingFlushForce = false;
  private readonly pendingFlushConvIds = new Set<string>();
  private readonly pendingFlushDeviceIds = new Set<string>();
  private groupFlushInFlight: Promise<{ flushed: number; waiting: number }> | null = null;

  async flushWaitingForGroupKey(
    host: GroupQueueHost,
    targetGroupId?: string,
  ): Promise<{ flushed: number; waiting: number }> {
    if (this.groupFlushInFlight) return this.groupFlushInFlight;
    const run = (async () => {
      const gsk = host.getGroupSenderKeyService();
      if (!gsk || !host.outboxStore.listWaitingForGroupKey) {
        return { flushed: 0, waiting: 0 };
      }
      const now = host.clock();
      const sealed = host.getSealedSender();
      const groupIds = targetGroupId
        ? [targetGroupId]
        : (await host.outboxStore.listWaitingGroupKeyIds?.(now)) ?? [];
      let flushed = 0;
      let waiting = 0;

      for (const groupId of groupIds) {
        const entries = await host.outboxStore.listWaitingForGroupKey(groupId, now);
        if (entries.length === 0) {
          this.groupBackoffById.delete(groupId);
          continue;
        }
        const clearedAt = sealed ? await sealed.getGroupDeliveryKeyClearedAt(groupId) : null;
        if (clearedAt !== null) {
          if (now - clearedAt >= GROUP_KEY_WAIT_UI_BOUND_MS) {
            for (const entry of entries) {
              const local = await host.messageStore.getByClientId(entry.clientMessageId);
              if (local && local.status === "pending") {
                await host.messageStore.updateStatus(local.id, "waiting_for_group_key");
              }
            }
          }
          waiting += entries.length;
          continue;
        }
        const grpBackoff = this.groupBackoffById.get(groupId);
        if (grpBackoff && now < grpBackoff.nextRetryAt) {
          waiting += entries.length;
          continue;
        }
        const disappearing = host.getDisappearing();
        for (let i = 0; i < entries.length; i++) {
          const entry = entries[i];
          try {
            const stillCleared = sealed ? await sealed.getGroupDeliveryKeyClearedAt(groupId) : null;
            if (stillCleared !== null) {
              waiting += entries.length - i;
              break;
            }
            const ttlSec = (await disappearing?.ttlOfMessage(entry.localMessageId)) ?? 0;
            const res = await gsk.encryptAndSendGroupText(
              groupId,
              withExpiry(host.groupTextPlaintext(entry.plaintext, entry.clientMessageId), ttlSec),
            );
            await host.outboxStore.markReceipted(entry.clientMessageId, now);
            await host.messageStore.updateServerEnvelopeId(
              entry.localMessageId,
              res.envelopeIds[0] ?? entry.clientMessageId,
            );
            await host.messageStore.updateStatus(entry.localMessageId, "sent");
            this.groupBackoffById.delete(groupId);
            flushed++;
          } catch (e) {
            if (e instanceof GroupDeliveryKeyPendingError) {
              if (now - e.clearedAt >= GROUP_KEY_WAIT_UI_BOUND_MS) {
                for (let j = i; j < entries.length; j++) {
                  const local = await host.messageStore.getByClientId(entries[j].clientMessageId);
                  if (local && local.status === "pending") {
                    await host.messageStore.updateStatus(local.id, "waiting_for_group_key");
                  }
                }
              }
              const prevG = this.groupBackoffById.get(groupId);
              const attG = (prevG?.attempts ?? 0) + 1;
              this.groupBackoffById.set(groupId, { attempts: attG, nextRetryAt: now + Math.min(PEER_KEY_BACKOFF_MAX_MS, PEER_KEY_BACKOFF_BASE_MS * 2 ** (attG - 1)) });
              waiting += entries.length - i;
              break;
            }
            const prevG = this.groupBackoffById.get(groupId);
            const attG = (prevG?.attempts ?? 0) + 1;
            this.groupBackoffById.set(groupId, { attempts: attG, nextRetryAt: now + Math.min(PEER_KEY_BACKOFF_MAX_MS, PEER_KEY_BACKOFF_BASE_MS * 2 ** (attG - 1)) });
            waiting += entries.length - i;
            break;
          }
        }
      }
      return { flushed, waiting };
    })();
    this.groupFlushInFlight = run;
    try {
      return await run;
    } finally {
      if (this.groupFlushInFlight === run) this.groupFlushInFlight = null;
    }
  }

  resetBackoffForDevice(deviceId: string): void {
    const convId = this.deviceToConv.get(deviceId);
    if (convId) this.backoffByConv.delete(convId);
    else this.backoffByConv.clear();
  }

  resetBackoffForConversation(conversationId: string): void {
    this.backoffByConv.delete(conversationId);
  }

  private scheduleBackoff(conversationId: string, now: number): void {
    const prev = this.backoffByConv.get(conversationId);
    const attempts = (prev?.attempts ?? 0) + 1;
    const delay = Math.min(PEER_KEY_BACKOFF_MAX_MS, PEER_KEY_BACKOFF_BASE_MS * 2 ** (attempts - 1));
    this.backoffByConv.set(conversationId, { attempts, nextRetryAt: now + delay });
  }

  async enqueueWaiting(
    host: PeerQueueHost,
    args: {
      conversation: Conversation;
      id: string;
      clientId: string;
      text: string;
      createdAt: number;
      ttlSec: number;
      error: PeerSealedDeliveryPendingError;
    },
  ): Promise<void> {
    const { conversation, id, clientId, text, createdAt, ttlSec, error } = args;
    const now = host.clock();
    this.deviceToConv.set(conversation.peerDeviceId, conversation.id);
    this.deviceToConv.set(error.recipientDeviceId, conversation.id);

    await host.outboxStore.upsertPending({
      clientMessageId: clientId,
      localMessageId: id,
      conversationId: conversation.id,
      peerUserId: conversation.peerUserId,
      peerDeviceId: conversation.peerDeviceId,
      plaintext: text,
      payloadKind: "text",
      status: "waiting_for_peer_key",
      createdAt,
      expiresAt: createdAt + OUTBOX_TTL_MS,
    });
    await host.outboxStore.trimConversation(conversation.id, OUTBOX_MAX_PER_CONVERSATION);
    // Prevent generic sendRetry from ever retrying this message over an identified path.
    await host.sendRetry?.markDelivered(clientId);

    let priorWaiting = false;
    if (!error.permanent && host.outboxStore.listWaitingForPeerKey) {
      const existing = await host.outboxStore.listWaitingForPeerKey(conversation.id, now);
      for (const row of existing) {
        if (row.clientMessageId === clientId) continue;
        const m = await host.messageStore.getByClientId(row.clientMessageId);
        if (m?.status === "waiting_for_peer_key") {
          priorWaiting = true;
          break;
        }
      }
    }
    const showWaiting = error.permanent || priorWaiting || now - createdAt >= PEER_KEY_UI_BOUND_MS;
    await host.messageStore.updateStatus(id, showWaiting ? "waiting_for_peer_key" : "pending");
    if (!error.permanent) {
      this.scheduleBackoff(conversation.id, now);
    } else {
      this.backoffByConv.set(conversation.id, { attempts: 1, nextRetryAt: now + PEER_KEY_BACKOFF_MAX_MS });
    }

    const rawPreview = text.slice(0, 120);
    const disappearing = host.getDisappearing();
    const storedPreview =
      ttlSec > 0 && disappearing
        ? await disappearing.sealPreviewIfExpiring(conversation.id, rawPreview, id)
        : rawPreview;
    await host.conversationStore.upsert({
      ...conversation,
      lastMessagePreview: storedPreview,
      lastMessageAt: createdAt,
    });
  }

  async flushWaiting(
    host: PeerQueueHost,
    targetConversationId?: string,
    opts?: { force?: boolean; deviceId?: string },
  ): Promise<{ flushed: number; waiting: number }> {
    if (opts?.deviceId) this.resetBackoffForDevice(opts.deviceId);
    if (opts?.force && targetConversationId) this.resetBackoffForConversation(targetConversationId);
    if (this.flushInFlight) {
      if (opts?.force || opts?.deviceId || targetConversationId) {
        this.pendingFlush = true;
        if (opts?.force) this.pendingFlushForce = true;
        if (opts?.deviceId) this.pendingFlushDeviceIds.add(opts.deviceId);
        if (targetConversationId) {
          this.pendingFlushConvIds.add(targetConversationId);
        } else {
          this.pendingFlushAll = true;
        }
      }
      return this.flushInFlight;
    }

    const runPass = async (
      passConvIds: string[] | null,
      forcePass: boolean,
    ): Promise<{ flushed: number; waiting: number }> => {
      if (!host.outboxStore.listWaitingForPeerKey) {
        return { flushed: 0, waiting: 0 };
      }
      const now = host.clock();
      const convIds =
        passConvIds ?? (await host.outboxStore.listWaitingPeerKeyConversationIds?.(now)) ?? [];
      let flushed = 0;
      let waiting = 0;

      for (const conversationId of convIds) {
        const entries = await host.outboxStore.listWaitingForPeerKey(conversationId, now);
        if (entries.length === 0) {
          this.backoffByConv.delete(conversationId);
          continue;
        }
        const conversation = await host.conversationStore.getById(conversationId);
        if (!conversation) {
          waiting += entries.length;
          continue;
        }
        const backoff = this.backoffByConv.get(conversationId);
        if (!forcePass && backoff && now < backoff.nextRetryAt) {
          waiting += entries.length;
          continue;
        }

        const disappearing = host.getDisappearing();
        for (let i = 0; i < entries.length; i++) {
          const entry = entries[i];
          try {
            const ttlSec = (await disappearing?.ttlOfMessage(entry.localMessageId)) ?? 0;
            const res = await host.encryptAndPost(
              conversation,
              withExpiry(host.textPlaintext(entry.plaintext, entry.clientMessageId), ttlSec),
              { sentAt: entry.createdAt },
            );
            await host.outboxStore.markReceipted(entry.clientMessageId, now);
            await host.messageStore.updateServerEnvelopeId(entry.localMessageId, res.envelopeId);
            await host.messageStore.updateStatus(entry.localMessageId, "sent");
            flushed++;
          } catch (e) {
            if (isQuietDbCancel(e)) {
              waiting += entries.length - i;
              break;
            }
            if (e instanceof PeerSealedDeliveryPendingError) {
              if (e.permanent) {
                for (let j = i; j < entries.length; j++) {
                  const local = await host.messageStore.getByClientId(entries[j].clientMessageId);
                  if (local && local.status === "pending") {
                    await host.messageStore.updateStatus(local.id, "waiting_for_peer_key");
                  }
                }
                this.backoffByConv.set(conversationId, { attempts: 1, nextRetryAt: now + PEER_KEY_BACKOFF_MAX_MS });
              } else {
                for (let j = i; j < entries.length; j++) {
                  if (now - entries[j].createdAt >= PEER_KEY_UI_BOUND_MS) {
                    const local = await host.messageStore.getByClientId(entries[j].clientMessageId);
                    if (local && local.status === "pending") {
                      await host.messageStore.updateStatus(local.id, "waiting_for_peer_key");
                    }
                  }
                }
                this.scheduleBackoff(conversationId, now);
              }
              waiting += entries.length - i;
              break;
            }
            // Non-sealed transient error: keep strictly queued & back off.
            this.scheduleBackoff(conversationId, now);
            waiting += entries.length - i;
            break;
          }
        }
        if ((await host.outboxStore.listWaitingForPeerKey(conversationId, now)).length === 0) {
          this.backoffByConv.delete(conversationId);
        }
      }
      return { flushed, waiting };
    };

    const run = (async () => {
      let totalFlushed = 0;
      let lastWaiting = 0;
      let nextConvIds: string[] | null = targetConversationId ? [targetConversationId] : null;
      let nextForce = Boolean(opts?.force || opts?.deviceId);

      for (;;) {
        const res = await runPass(nextConvIds, nextForce);
        totalFlushed += res.flushed;
        lastWaiting = res.waiting;
        if (!this.pendingFlush) break;

        const runAll = this.pendingFlushAll;
        const runForce = this.pendingFlushForce || this.pendingFlushDeviceIds.size > 0;
        const convList = [...this.pendingFlushConvIds];
        this.pendingFlush = false;
        this.pendingFlushAll = false;
        this.pendingFlushForce = false;
        this.pendingFlushConvIds.clear();
        this.pendingFlushDeviceIds.clear();

        nextConvIds = runAll || convList.length === 0 ? null : convList;
        nextForce = runForce;
      }

      return { flushed: totalFlushed, waiting: lastWaiting };
    })();

    this.flushInFlight = run;
    try {
      return await run;
    } finally {
      if (this.flushInFlight === run) this.flushInFlight = null;
    }
  }
}
