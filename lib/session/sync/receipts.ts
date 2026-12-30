import { devWarn } from "@/lib/ui/logger";
import type { IConversationStore } from "@/lib/db/conversation-store";
import { isQuietDbCancel } from "@/lib/db/db-errors";
import type { IGroupReceiptStore } from "@/lib/db/group-receipt-store";
import type { IGroupStore } from "@/lib/db/group-store";
import type { IIdentityStore } from "@/lib/db/identity-store";
import type { Conversation, LocalMessage } from "@/lib/db/types";
import type { ReadSyncItem } from "@/lib/protocol/own-sync";
import {
  serializeReactionPayload,
  serializeReceiptPayload,
  withExpiry,
  type ReactionOp,
} from "@/lib/protocol/payload";
import type { DisappearingService } from "@/lib/session/disappearing/disappearing-service";
import type { GroupSenderKeyService } from "@/lib/session/group-sender-key-service";
import type { Clock } from "@/lib/session/inbound/constants";
import type { InboundEnvelopeProcessor } from "@/lib/session/inbound/inbound-envelope-processor";
import type { ReadSyncService } from "@/lib/session/own-sync/read-sync-service";

export interface ReceiptsHelperHost {
  inbound: InboundEnvelopeProcessor;
  readSync: ReadSyncService;
  conversationStore: IConversationStore;
  identityStore: IIdentityStore;
  groupStore: IGroupStore | null;
  groupReceiptStore: IGroupReceiptStore | null;
  clock: Clock;
  sendGuard: () => void;
  readReceiptsEnabled: () => boolean;
  getDisappearing: () => DisappearingService | null;
  getGroupSenderKeyService: () => GroupSenderKeyService | null;
  onConversationRead?: (conversationId: string) => void | Promise<void>;
  encryptAndPost: (
    conversation: Conversation,
    plaintext: string,
    opts?: { background?: boolean; sentAt?: number },
  ) => Promise<{ envelopeId: string }>;
}

/**
 * Handles local read marks, own-device read sync, 1:1/group read receipts,
 * reactions, and group control messages.
 */
export class SyncReceiptsHelper {
  private readonly sentDirectReadReceipts = new Set<string>();

  constructor(private readonly host: ReceiptsHelperHost) {}

  async markMessagesRead(
    conversationId: string,
    messages: readonly LocalMessage[],
  ): Promise<number> {
    const incoming = messages.filter(
      (m) => m.direction === "incoming" && m.kind !== "system" && m.senderDeviceId !== "system",
    );
    if (incoming.length === 0) return 0;
    try {
      void this.host.onConversationRead?.(conversationId);
    } catch {
      /* never fail read-marking on notification clear */
    }
    const now = this.host.clock();
    const group = this.host.groupStore ? await this.host.groupStore.getGroup(conversationId) : null;
    // FEAT-29: while a group invite is pending, do not mark read or enqueue own-device read sync (it.g = true).
    if (group?.inviteState === "pending") return 0;
    const chatKey = group
      ? group.id
      : (await this.host.conversationStore.getById(conversationId))?.peerUserId;
    if (!chatKey) return 0;
    const fresh = await this.host.inbound.applyReads(
      incoming.map((m) => ({ message: m, readAtMs: now })),
      { isGroup: !!group },
    );
    if (fresh.length === 0) return 0;
    const items: ReadSyncItem[] = fresh
      .filter((m) => !!m.clientId)
      .map((m) => {
        const it: ReadSyncItem = { c: chatKey, m: m.clientId!, a: now };
        if (group) it.g = true;
        if (m.senderUserId) it.s = m.senderUserId;
        return it;
      });
    try {
      await this.host.readSync.enqueue(items);
    } catch (e) {
      if (!isQuietDbCancel(e)) throw e;
    }
    return fresh.length;
  }

  async sendReaction(input: {
    conversationId: string;
    targetServerEnvelopeId: string;
    targetClientMessageId?: string;
    emoji: string;
    op: ReactionOp;
    groupId?: string;
  }): Promise<void> {
    this.host.sendGuard();
    const ttlSec = (await this.host.getDisappearing()?.ttlFor(input.groupId ?? input.conversationId)) ?? 0;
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
      const gsk = this.host.getGroupSenderKeyService();
      if (!gsk) throw new Error("Group crypto not ready");
      await gsk.encryptAndSendGroupPlaintext(input.groupId, plaintext);
      return;
    }
    const conversation = await this.host.conversationStore.getById(input.conversationId);
    if (!conversation) throw new Error("Conversation not found");
    await this.host.encryptAndPost(conversation, plaintext);
  }

  async sendGroupControl(
    groupId: string,
    event: "added" | "removed" | "left" | "renamed",
    opts?: { subjectUserId?: string; name?: string },
  ): Promise<void> {
    const gsk = this.host.getGroupSenderKeyService();
    if (!gsk) throw new Error("Group crypto not ready");
    await gsk.sendGroupControl(groupId, event, opts);
    const disappearing = this.host.getDisappearing();
    if (event === "added" && disappearing) {
      try {
        await disappearing.rebroadcastGroupTimer(groupId);
      } catch (e) {
        if (__DEV__) {
          devWarn(
            "[SyncService] timer rebroadcast failed",
            e instanceof Error ? e.message : e,
          );
        }
      }
    }
  }

  async markGroupMessagesRead(
    groupId: string,
    messages: { clientMessageId: string; senderUserId: string; senderDeviceId: string }[],
  ): Promise<void> {
    if (!this.host.groupReceiptStore || messages.length === 0) return;
    // FEAT-29: never send group read receipts (or record local read state) while invite is pending.
    const group = this.host.groupStore ? await this.host.groupStore.getGroup(groupId) : null;
    if (group?.inviteState === "pending") return;
    const local = await this.host.identityStore.getLocalIdentity();
    if (!local) return;
    const bySender = new Map<string, { userId: string; deviceId: string; ids: string[] }>();
    const now = this.host.clock();
    for (const m of messages) {
      if (m.senderUserId === local.userId) continue;
      await this.host.groupReceiptStore.upsert({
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
      const conversation: Conversation = {
        id: groupId,
        peerUserId: bucket.userId,
        peerUsername: bucket.userId.slice(0, 8),
        peerDeviceId: bucket.deviceId,
        lastMessagePreview: "",
        lastMessageAt: 0,
        unreadCount: 0,
      };
      await this.host.encryptAndPost(
        conversation,
        serializeReceiptPayload(bucket.ids, { kind: "read", groupId }),
        { background: true },
      );
    }
  }

  async sendDirectReadReceipts(
    conversationId: string,
    clientMessageIds: readonly string[],
  ): Promise<boolean> {
    if (!this.host.readReceiptsEnabled() || clientMessageIds.length === 0) return false;
    const conversation = await this.host.conversationStore.getById(conversationId);
    if (!conversation) return false;
    const freshIds: string[] = [];
    for (const rawId of clientMessageIds) {
      if (!rawId || this.sentDirectReadReceipts.has(rawId)) continue;
      this.sentDirectReadReceipts.add(rawId);
      freshIds.push(rawId);
    }
    if (freshIds.length === 0) return false;
    try {
      await this.host.encryptAndPost(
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
    return this.host.groupReceiptStore?.aggregate(groupId, clientMessageId) ?? null;
  }
  getGroupReceiptAggregates(groupId: string, clientMessageIds: readonly string[]) {
    return this.host.groupReceiptStore?.aggregateMany(groupId, clientMessageIds) ?? null;
  }
}
