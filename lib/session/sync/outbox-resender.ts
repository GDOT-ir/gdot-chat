/**
 * Outbox resend and session-reset recovery helpers extracted from outgoing-sender.ts.
 */
import { devWarn } from "@/lib/ui/logger";
import { protocolAddressId, sessionStoreKey } from "@/lib/crypto/signal-address";
import { isQuietDbCancel } from "@/lib/db/db-errors";
import type { IConversationStore } from "@/lib/db/conversation-store";
import type { IMessageStore } from "@/lib/db/message-store";
import type { IOutboxStore, OutboxEntry } from "@/lib/db/outbox-store";
import type { ISessionStore } from "@/lib/db/session-store";
import type { Conversation } from "@/lib/db/types";
import type { IMediaBlobCache } from "@/lib/media/media-blob-cache";
import {
  parseSignalPlaintext,
  serializeMediaPayload,
  type MediaPayload,
} from "@/lib/protocol/payload";
import type { GroupSenderKeyService } from "@/lib/session/group-sender-key-service";
import type { Clock } from "@/lib/session/inbound/constants";
import { OUTBOX_MAX_RESENDS } from "@/lib/session/outbox-constants";
import type { SyncServiceInboundDeps } from "./types";

export type OutboxResenderHost = {
  clock: Clock;
  conversationStore: IConversationStore;
  sessionStore: ISessionStore;
  outboxStore: IOutboxStore;
  messageStore: IMessageStore;
  mediaBlobCache: IMediaBlobCache | null;
  reuploadMediaBlob: SyncServiceInboundDeps["reuploadMediaBlob"] | null;
  attachmentExists: SyncServiceInboundDeps["attachmentExists"] | null;
  getSealedSender?: () => { isConfigured(): boolean } | null;
  getGroupSenderKeyService: () => GroupSenderKeyService | null;
  textPlaintext: (text: string, clientMessageId?: string) => string;
  groupTextPlaintext: (text: string, clientMessageId?: string) => string;
  stampForMessage: (localMessageId: string, plaintext: string) => Promise<string>;
  encryptAndPost: (conversation: Conversation, plaintext: string) => Promise<{ envelopeId: string }>;
};

export async function handleSessionResetRequestedImpl(
  host: OutboxResenderHost,
  fromDeviceId: string,
): Promise<void> {
  const all = await host.conversationStore.listAll();
  const conversation = all.find((c) => c.peerDeviceId === fromDeviceId);
  if (!conversation) return;
  await host.sessionStore.delete(sessionStoreKey(conversation.peerUserId, conversation.peerDeviceId));
  await host.sessionStore.delete(protocolAddressId(conversation.peerUserId, conversation.peerDeviceId));
  await host.sessionStore.delete(`${conversation.peerUserId}.1`);
  await host.sessionStore.delete(conversation.peerUserId);
  if (__DEV__) {
    devWarn("[SyncService] cleared session after SessionResetRequested", fromDeviceId);
  }
  await resendUnreceiptedAfterSessionResetImpl(host, conversation);
}

async function resendUnreceiptedAfterSessionResetImpl(
  host: OutboxResenderHost,
  conversation: Conversation,
): Promise<void> {
  const now = host.clock();
  await host.outboxStore.purgeExpired(now);
  if (host.mediaBlobCache) {
    await host.mediaBlobCache.purgeExpired(now);
  }
  const pendingMeta = await host.outboxStore.listPendingMetadataForPeerDevice(
    conversation.peerDeviceId,
    now,
  );
  for (const meta of pendingMeta) {
    if (meta.resendCount >= OUTBOX_MAX_RESENDS) continue;
    try {
      const entry = await host.outboxStore.get(meta.clientMessageId);
      if (!entry) continue;
      const built = await buildResendPlaintextImpl(host, conversation, entry, now);
      if (!built) continue;
      const plaintext = await host.stampForMessage(entry.localMessageId, built);
      await host.encryptAndPost(conversation, plaintext);
      await host.outboxStore.incrementResend(entry.clientMessageId, now);
      const local = await host.messageStore.getByClientId(entry.clientMessageId);
      if (local && local.status === "failed") {
        await host.messageStore.updateStatus(local.id, "sent");
      }
    } catch (e) {
      if (isQuietDbCancel(e)) continue;
      if (__DEV__) {
        devWarn("[SyncService] outbox resend failed", meta.clientMessageId, e instanceof Error ? e.message : e);
      }
    }
  }
}

async function buildResendPlaintextImpl(
  host: OutboxResenderHost,
  conversation: Conversation,
  entry: OutboxEntry,
  now: number,
): Promise<string | null> {
  if (entry.payloadKind !== "media") {
    return host.textPlaintext(entry.plaintext, entry.clientMessageId);
  }
  const parsed = parseSignalPlaintext(entry.plaintext);
  if (parsed.kind !== "media") return null;
  const descriptor: MediaPayload = { ...parsed.payload, clientMessageId: entry.clientMessageId };
  let serverHas = false;
  // SEC-104: Never probe anonymous/sealed-sender attachments with an authenticated status check.
  if (host.attachmentExists && !host.getSealedSender?.()?.isConfigured()) {
    try {
      serverHas = await host.attachmentExists(descriptor.attachmentId);
    } catch {
      serverHas = false;
    }
  }
  if (serverHas) return serializeMediaPayload(descriptor);
  const blob =
    entry.mediaBlobCached && host.mediaBlobCache
      ? await host.mediaBlobCache.get(entry.clientMessageId, now)
      : null;
  if (blob && host.reuploadMediaBlob) {
    const fresh = await host.reuploadMediaBlob({
      conversation,
      clientMessageId: entry.clientMessageId,
      descriptor,
      ciphertext: blob.ciphertext,
    });
    const next = { ...fresh, clientMessageId: entry.clientMessageId };
    await host.outboxStore.upsertPending({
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

export async function flushGroupOutboxImpl(host: OutboxResenderHost): Promise<void> {
  const gsk = host.getGroupSenderKeyService();
  if (!gsk) return;
  const now = host.clock();
  await host.outboxStore.purgeExpired(now);
  if (host.mediaBlobCache) {
    await host.mediaBlobCache.purgeExpired(now);
  }
  const pendingMeta = await host.outboxStore.listPendingGroupMetadata(now);
  for (const meta of pendingMeta) {
    const groupId = meta.groupId;
    if (!groupId || meta.resendCount >= OUTBOX_MAX_RESENDS) continue;
    try {
      const local = await host.messageStore.getByClientId(meta.clientMessageId);
      if (meta.payloadKind !== "media") {
        if (!local || local.status !== "failed") continue;
      } else if (local && local.status !== "failed") {
        // SEC-104: Under sealed sender, skip authenticated probing of already-sent group media
        // so we neither leak sender identity nor trigger duplicate resend loops.
        if (host.getSealedSender?.()?.isConfigured()) continue;
        if (host.attachmentExists) {
          const attId = meta.mediaAttachmentId;
          if (attId) {
            try {
              if (await host.attachmentExists(attId)) continue;
            } catch {
              /* treat as missing -> resend */
            }
          }
        }
      }
      const entry = await host.outboxStore.get(meta.clientMessageId);
      if (!entry) continue;
      const body =
        entry.payloadKind === "media"
          ? await buildGroupResendPlaintextImpl(host, entry, now)
          : host.groupTextPlaintext(entry.plaintext, entry.clientMessageId);
      if (!body) continue;
      await gsk.encryptAndSendGroupPlaintext(
        groupId,
        await host.stampForMessage(entry.localMessageId, body),
      );
      await host.outboxStore.incrementResend(entry.clientMessageId, now);
      if (local && local.status === "failed") {
        await host.messageStore.updateStatus(local.id, "sent");
      }
    } catch (e) {
      if (isQuietDbCancel(e)) continue;
      if (__DEV__) {
        devWarn("[SyncService] group outbox resend failed", meta.clientMessageId, e instanceof Error ? e.message : e);
      }
    }
  }
}

async function buildGroupResendPlaintextImpl(
  host: OutboxResenderHost,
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
  return buildResendPlaintextImpl(host, conversation, entry, now);
}
