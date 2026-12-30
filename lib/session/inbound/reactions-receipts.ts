import { devWarn } from "@/lib/ui/logger";
import type { MessageEnvelopeDto } from "@/lib/api/api-types";
import { randomUUID } from "@/lib/crypto/random-id";
import { isQuietDbCancel } from "@/lib/db/db-errors";
import type { Conversation, LocalMessage } from "@/lib/db/types";
import {
  serializeReceiptPayload,
  type GroupControlPayload,
  type ReactionOp,
  type ReceiptPayload,
} from "@/lib/protocol/payload";

import { UNDISPLAYABLE_MESSAGE_PLACEHOLDER } from "./constants";
import { OWN_SYNC_PARK_TTL_MS, type InboundRuntime } from "./types";
import { touchGroupPreview } from "./verify";

export async function insertPlaceholder(
  rt: InboundRuntime,
  
  conversation: Conversation,
  env: Pick<
    MessageEnvelopeDto,
    "id" | "senderDeviceId" | "messageType" | "createdAt"
  > & { senderUserId?: string },
  isGroup = false,
): Promise<void> {
  const existing = await rt.deps.messageStore.getByServerEnvelopeId(env.id);
  if (existing) return;
  const createdAt = Date.parse(env.createdAt) || rt.clock();
  const msg: LocalMessage = {
    id: randomUUID(),
    clientId: randomUUID(),
    conversationId: conversation.id,
    direction: "incoming",
    kind: "text",
    plaintext: UNDISPLAYABLE_MESSAGE_PLACEHOLDER,
    messageType:
      env.messageType === 2 || env.messageType === 3
        ? env.messageType
        : undefined,
    status: "delivered",
    senderDeviceId: env.senderDeviceId,
    serverEnvelopeId: env.id,
    createdAt,
  };
  await rt.deps.messageStore.insert(msg);
  if (isGroup) {
    await touchGroupPreview(rt, conversation.id, UNDISPLAYABLE_MESSAGE_PLACEHOLDER, createdAt);
    return;
  }
  await rt.deps.conversationStore.upsert({
    ...conversation,
    lastMessagePreview: UNDISPLAYABLE_MESSAGE_PLACEHOLDER.slice(0, 120),
    lastMessageAt: createdAt,
    unreadCount: conversation.unreadCount + 1,
  });
}

export async function applyIncomingReaction(
  rt: InboundRuntime,
  
  conversation: Conversation,
  senderUserId: string,
  op: ReactionOp,
  emoji: string,
  targetServerEnvelopeId: string,
  targetClientMessageId?: string,
): Promise<void> {
  // Group messages: each recipient device has its own server envelope id, so try the sender's
  // stable client id as well (present in reactions from apps with the round 9 fix and in group
  // texts sent by them).
  const target =
    (await rt.deps.messageStore.getByServerEnvelopeId(targetServerEnvelopeId)) ??
    (targetClientMessageId ? await rt.deps.messageStore.getByClientId(targetClientMessageId) : null) ??
    (await rt.deps.messageStore.getByClientId(targetServerEnvelopeId));
  if (!target) {
    if (__DEV__) {
      devWarn(
        "[InboundEnvelopeProcessor] reaction for unknown envelope",
        targetServerEnvelopeId,
      );
    }
    return;
  }
  await rt.deps.reactionStore.apply(target.id, emoji, senderUserId, op);
  rt.deps.onReactionApplied?.(conversation.id);
}


export async function applyIncomingReceipt(
  rt: InboundRuntime,
  
  conversation: Conversation,
  payload: ReceiptPayload,
  senderUserId: string,
  senderDeviceId: string,
): Promise<void> {
  const kind = payload.kind ?? "delivered";
  const outbox = rt.deps.outboxStore;
  const now = rt.clock();
  const groupId = payload.groupId;

  for (const clientMessageId of payload.messageIds) {
    if (groupId && rt.deps.groupReceiptStore) {
      await rt.deps.groupReceiptStore.upsert({
        groupId,
        clientMessageId,
        fromUserId: senderUserId,
        fromDeviceId: senderDeviceId,
        kind,
        at: now,
      });
    }
    const local = await rt.deps.messageStore.getByClientId(clientMessageId);
    if (!local && !groupId && rt.deps.ownSyncStore && (kind === "delivered" || kind === "read")) {
      // Phase 3 round 1 / N4-14: a contact's receipt for a message another of our devices sent
      // can arrive before that device's transcript; park delivered and read under distinct keys
      // so a late delivered receipt can never overwrite a parked read receipt.
      await rt.deps.ownSyncStore.park({
        key: (kind === "read" ? "rcpt_read:" : "rcpt:") + clientMessageId,
        kind: "receipt",
        data: { from: senderUserId, kind },
        expiresAt: now + OWN_SYNC_PARK_TTL_MS,
      });
    }
    if (local && local.direction === "outgoing") {
      if (kind === "read" && local.status !== "read") {
        await rt.deps.messageStore.updateStatus(local.id, "read");
        rt.deps.onMessageDelivered?.(conversation.id, local.id);
      } else if (
        kind === "delivered" &&
        local.status !== "delivered" &&
        local.status !== "read"
      ) {
        await rt.deps.messageStore.updateStatus(local.id, "delivered");
        rt.deps.onMessageDelivered?.(conversation.id, local.id);
      }
    }
    if (outbox && (kind === "delivered" || kind === "read")) {
      await outbox.markReceipted(clientMessageId, now);
    }
  }
  if (outbox) {
    await outbox.purgeReceipted();
  }
}

// ---------------------------------------------------------------------------------------------
// Phase 3 round 1 — own-device sync
// ---------------------------------------------------------------------------------------------

export async function applyIncomingGroupControl(
  rt: InboundRuntime,
  
  groupId: string,
  senderUserId: string,
  payload: GroupControlPayload,
  serverEnvelopeId: string,
): Promise<void> {
  if (payload.actorUserId !== senderUserId) return;

  if (payload.event === "left") {
    const subject = payload.subjectUserId ?? payload.actorUserId;
    if (subject !== payload.actorUserId) return;
  } else {
    const members = await rt.deps.groupStore?.listMembers(groupId, false);
    const actor = members?.find((m) => m.userId === payload.actorUserId);
    const group = await rt.deps.groupStore?.getGroup(groupId);
    const localId = (await rt.deps.localUserId?.()) ?? "";
    const actorIsAdmin =
      actor?.role === "admin" ||
      group?.createdByUserId === payload.actorUserId ||
      (group?.myRole === "admin" && payload.actorUserId === localId);
    if (!actorIsAdmin) return;
  }

  await rt.deps.applyGroupControl?.({
    groupId,
    event: payload.event,
    actorUserId: payload.actorUserId,
    subjectUserId: payload.subjectUserId,
    name: payload.name,
    serverEnvelopeId,
  });
}

/**
 * Delivery receipt for a just-stored message. Never waits for the network: 1:1 receipts are
 * written to the durable retry queue (survives a crash / offline) and flushed in the
 * background, batched per conversation; group receipts (best effort, as before) are sent
 * fire-and-forget. The inbox loop moves straight on to the next envelope.
 */
export async function maybeSendDeliveryReceipt(
  rt: InboundRuntime,
  
  conversation: Conversation,
  messageIds: string[],
  groupId?: string | null,
): Promise<void> {
  if (messageIds.length === 0) return;
  // FEAT-29: do not send group delivery receipts while invite is pending (avoids revealing presence).
  if (groupId && rt.deps.groupStore) {
    const group = await rt.deps.groupStore.getGroup(groupId).catch(() => null);
    if (group?.inviteState === "pending") return;
  }
  const retry = rt.deps.receiptRetry;
  if (retry && !groupId) {
    try {
      await retry.enqueue(conversation, messageIds);
    } catch (e) {
      // Lock / close race: same as before — leave the envelope on the server (no ack).
      if (isQuietDbCancel(e)) throw e;
      if (__DEV__) {
        devWarn(
          "[InboundEnvelopeProcessor] delivery receipt enqueue failed",
          e instanceof Error ? e.message : e,
        );
      }
      return;
    }
    retry.requestFlush();
    return;
  }
  if (!rt.deps.sendEncrypted) return;
  void rt.deps
    .sendEncrypted(
      conversation,
      serializeReceiptPayload(messageIds, {
        kind: "delivered",
        ...(groupId ? { groupId } : {}),
      }),
    )
    .catch((e: unknown) => {
      if (__DEV__) {
        devWarn(
          "[InboundEnvelopeProcessor] delivery receipt send failed",
          e instanceof Error ? e.message : e,
        );
      }
    });
}

