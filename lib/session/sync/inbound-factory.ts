import { devWarn } from "@/lib/ui/logger";
import type { MessagesApi } from "@/lib/api/messages-api";
import type { SignalService } from "@/lib/crypto/signal-service";
import type { IConversationStore } from "@/lib/db/conversation-store";
import type { MemorySessionResetCooldownStore } from "@/lib/db/envelope-attempt-store";
import type { IGroupReceiptStore } from "@/lib/db/group-receipt-store";
import type { IGroupStore } from "@/lib/db/group-store";
import type { IIdentityStore } from "@/lib/db/identity-store";
import type { IMessageStore } from "@/lib/db/message-store";
import type { IOutboxStore } from "@/lib/db/outbox-store";
import type { IOwnSyncStore } from "@/lib/db/own-sync-store";
import type { IReactionStore } from "@/lib/db/reaction-store";
import type { Conversation } from "@/lib/db/types";
import type { MessageChangeBus } from "@/lib/chat/message-change-bus";
import type { KtGossip } from "@/lib/identity/kt-verifier";
import type { MediaTransferService } from "@/lib/media/media-transfer";
import type { AuthStore } from "@/lib/session/auth-store";
import { appLockStore } from "@/lib/session/app-lock-store";
import type { GroupSenderKeyService } from "@/lib/session/group-sender-key-service";
import { InboundEnvelopeProcessor } from "@/lib/session/inbound/inbound-envelope-processor";
import type { Clock } from "@/lib/session/inbound/constants";
import { OUTBOX_TTL_MS } from "@/lib/session/outbox-constants";
import { ReceiptRetryService } from "@/lib/session/receipt-retry";
import { SendRetryService } from "@/lib/session/send-retry";
import type {
  ReactionAppliedHandler,
  SyncErrorHandler,
  SyncServiceDeviceDirectory,
  SyncServiceInboundDeps,
} from "./types";

export interface InboundFactoryHost {
  messagesApi: MessagesApi;
  signalService: SignalService;
  messageStore: IMessageStore;
  conversationStore: IConversationStore;
  identityStore: IIdentityStore;
  authStore: AuthStore;
  reactionStore: IReactionStore;
  mediaTransfer: MediaTransferService | null;
  inboundDeps: SyncServiceInboundDeps;
  outboxStore: IOutboxStore;
  groupStore: IGroupStore | null;
  groupReceiptStore: IGroupReceiptStore | null;
  ktGossip: KtGossip | null;
  ownSyncStore: IOwnSyncStore;
  deviceDirectory: SyncServiceDeviceDirectory | null;
  messageChanges: MessageChangeBus;
  sessionResetCooldown: MemorySessionResetCooldownStore;
  clock: Clock;
  getGroupSenderKeyService: () => GroupSenderKeyService | null;
  encryptAndPost: (
    conversation: Conversation,
    plaintext: string,
    opts?: { background?: boolean; sentAt?: number },
  ) => Promise<{ envelopeId: string }>;
  stampForMessage: (localMessageId: string, plaintext: string) => Promise<string>;
  textPlaintext: (text: string, clientMessageId?: string) => string;
  groupTextPlaintext: (text: string, clientMessageId?: string) => string;
  emitMessageRequestsChanged: () => void;
  getOnError: () => SyncErrorHandler | null;
  getOnReactionApplied: () => ReactionAppliedHandler | null;
}

export function createReceiptRetryService(host: InboundFactoryHost): ReceiptRetryService | null {
  if (!host.inboundDeps.pendingReceiptStore) return null;
  return new ReceiptRetryService({
    store: host.inboundDeps.pendingReceiptStore,
    // Receipts are background traffic: they never block or defer inbox pulls.
    sendEncrypted: (conversation, plaintext) =>
      host.encryptAndPost(conversation, plaintext, { background: true }).then(() => undefined),
    getConversation: (id) => host.conversationStore.getById(id),
    clock: host.clock,
  });
}

export function createSendRetryService(host: InboundFactoryHost): SendRetryService | null {
  if (!host.inboundDeps.pendingOutgoingSendStore) return null;
  return new SendRetryService({
    store: host.inboundDeps.pendingOutgoingSendStore,
    getConversation: async (id) => {
      const c = await host.conversationStore.getById(id);
      if (c) return c;
      const g = await host.groupStore?.getGroup(id);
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
      if (host.groupStore && (await host.groupStore.getGroup(conversation.id))) {
        const gsk = host.getGroupSenderKeyService();
        if (!gsk) throw new Error("Group crypto not ready");
        const result = await gsk.encryptAndSendGroupText(
          conversation.id,
          await host.stampForMessage(localMessageId, host.groupTextPlaintext(plaintext, clientMessageId)),
        );
        const envelopeId = result.envelopeIds[0] ?? clientMessageId;
        await host.messageStore.updateServerEnvelopeId(localMessageId, envelopeId);
        await host.groupStore?.touchPreview(conversation.id, plaintext.slice(0, 120), host.clock());
        await host.outboxStore.upsertPending({
          clientMessageId,
          localMessageId,
          conversationId: conversation.id,
          peerUserId: "group",
          peerDeviceId: "group",
          plaintext,
          payloadKind: "text",
          groupId: conversation.id,
          createdAt: host.clock(),
          expiresAt: host.clock() + OUTBOX_TTL_MS,
        });
        return;
      }
      const result = await host.encryptAndPost(
        conversation,
        await host.stampForMessage(localMessageId, host.textPlaintext(plaintext, clientMessageId)),
      );
      await host.messageStore.updateServerEnvelopeId(localMessageId, result.envelopeId);
      await host.conversationStore.upsert({
        ...conversation,
        lastMessagePreview: plaintext.slice(0, 120),
        lastMessageAt: host.clock(),
      });
      await host.outboxStore.upsertPending({
        clientMessageId,
        localMessageId,
        conversationId: conversation.id,
        peerUserId: conversation.peerUserId,
        peerDeviceId: conversation.peerDeviceId,
        plaintext,
        payloadKind: "text",
        createdAt: host.clock(),
        expiresAt: host.clock() + OUTBOX_TTL_MS,
      });
    },
    onDelivered: async (localMessageId) => {
      await host.messageStore.updateStatus(localMessageId, "sent");
    },
    onGiveUp: async (localMessageId) => {
      await host.messageStore.updateStatus(localMessageId, "failed");
    },
    clock: host.clock,
  });
}

export function createInboundProcessor(
  host: InboundFactoryHost,
  receiptRetry: ReceiptRetryService | null,
): InboundEnvelopeProcessor {
  const { inboundDeps } = host;
  return new InboundEnvelopeProcessor({
    messagesApi: host.messagesApi,
    signalService: host.signalService,
    messageStore: host.messageStore,
    conversationStore: host.conversationStore,
    reactionStore: host.reactionStore,
    quarantineStore: inboundDeps.quarantineStore,
    blockedSenderStore: inboundDeps.blockedSenderStore ?? null,
    onMessageRequestsChanged: () => host.emitMessageRequestsChanged(),
    attemptStore: inboundDeps.attemptStore,
    sessionResetApi: inboundDeps.sessionResetApi,
    sessionResetCooldown: host.sessionResetCooldown,
    mediaTransfer: host.mediaTransfer,
    outboxStore: host.outboxStore,
    sendEncrypted: (conversation, plaintext) =>
      host.encryptAndPost(conversation, plaintext, { background: true }).then(() => undefined),
    receiptRetry,
    isDbReady: () => appLockStore.isUnlocked,
    clock: host.clock,
    resolveUsername: inboundDeps.resolveUsername,
    decryptGroupCiphertext: (args) =>
      inboundDeps.decryptGroupCiphertext
        ? inboundDeps.decryptGroupCiphertext(args)
        : host.getGroupSenderKeyService()
          ? host.getGroupSenderKeyService()!.tryDecryptGroupCiphertext(args)
          : Promise.resolve("failed" as const),
    ingestSenderKeyDistribution: (plaintext, ctx) =>
      inboundDeps.ingestSenderKeyDistribution
        ? inboundDeps.ingestSenderKeyDistribution(plaintext, ctx)
        : host.getGroupSenderKeyService()
          ? host.getGroupSenderKeyService()!.ingestControlPlaintext(plaintext, ctx)
          : Promise.resolve(false),
    ingestOwnDeviceControl: inboundDeps.ingestOwnDeviceControl,
    ingestProfileControl: inboundDeps.ingestProfileControl
      ? (plaintext, ctx) =>
          inboundDeps.ingestProfileControl!(plaintext, {
            ...ctx,
            senderUserId: ctx.senderUserId ?? "",
          })
      : undefined,
    onSenderBlocked: inboundDeps.onSenderBlocked,
    onSenderUnblocked: inboundDeps.onSenderUnblocked,
    onMessageRequestAccepted: inboundDeps.onMessageRequestAccepted,
    onMessageRequestRejected: inboundDeps.onMessageRequestRejected,
    hasCachedPeerProfile: inboundDeps.hasCachedPeerProfile,
    ingestStrangerProfileRevocation: inboundDeps.ingestStrangerProfileRevocation,
    groupStore: host.groupStore,
    groupReceiptStore: host.groupReceiptStore,
    ktGossip: host.ktGossip,
    applyGroupControl: (args) =>
      host.getGroupSenderKeyService()
        ? host.getGroupSenderKeyService()!.applyVerifiedGroupControl(args)
        : Promise.resolve(),
    localUserId: () => host.authStore.getUserId(),
    localDeviceId: async () => (await host.identityStore.getLocalIdentity())?.deviceId ?? null,
    ownSyncStore: host.ownSyncStore,
    onReadStateChanged: (ids) => {
      for (const id of ids) host.messageChanges.emit(id);
    },
    resolvePeerDeviceId: async (userId) => {
      if (!host.deviceDirectory) return null;
      try {
        return (await host.deviceDirectory.sendableDevices(userId))[0]?.deviceId ?? null;
      } catch {
        return null;
      }
    },
    logFailure: ({ envelopeId, errorClass, errorName }) => {
      if (__DEV__) {
        devWarn("[SyncService] inbound failure", envelopeId, errorClass, errorName);
      }
      const onError = host.getOnError();
      if (errorClass === "transient") {
        onError?.("Waiting to retry an undecryptable message…");
      } else if (errorClass === "needs_user") {
        onError?.("A message is held until you accept this contact's new safety number.");
      } else if (errorClass === "message_request") {
        onError?.("New message request received.");
      }
    },
    onReactionApplied: (conversationId) => {
      host.getOnReactionApplied()?.(conversationId);
    },
    onIncomingMessage: inboundDeps.onIncomingMessage,
  });
}
