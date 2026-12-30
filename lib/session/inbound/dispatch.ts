import { shouldAutoDownloadIncoming } from "@/lib/media/auto-download-policy";
import type { MessageEnvelopeDto } from "@/lib/api/api-types";
import { randomUUID } from "@/lib/crypto/random-id";
import type { Conversation, LocalMessage } from "@/lib/db/types";
import { isOwnSyncPlaintext } from "@/lib/protocol/own-sync";
import type { ControlPlaintextContext } from "@/lib/session/group-sender-key-service";
import {
  expiryOf,
  mediaPreviewLabel as mediaLabel,
  parseSignalPlaintext,
} from "@/lib/protocol/payload";
import { useMediaStore } from "@/stores/media-store";

import { applyParkedReads, insertOwnOutgoingText } from "./own-sync";
import {
  applyIncomingGroupControl,
  applyIncomingReaction,
  applyIncomingReceipt,
  insertPlaceholder,
  maybeSendDeliveryReceipt,
} from "./reactions-receipts";
import { isInvalidStructuredPayload, isUnknownGdotControlPlaintext } from "./structured-payload";
import type { InboundRuntime } from "./types";
import { touchGroupPreview } from "./verify";

export async function dispatchPlaintext(
  rt: InboundRuntime,
  
  env: MessageEnvelopeDto,
  conversation: Conversation,
  plaintext: string,
  opts?: { skipAck?: boolean; channel?: ControlPlaintextContext["channel"] },
): Promise<void> {
  if (rt.deps.ingestSenderKeyDistribution) {
    const channel = opts?.channel ?? "direct";
    // Authenticated sender: the Signal session address we decrypted with
    // (direct), or the server-attested envelope sender (group fan-out).
    const ctx: ControlPlaintextContext = {
      senderUserId:
        channel === "direct" ? conversation.peerUserId : env.senderUserId,
      senderDeviceId: env.senderDeviceId,
      channel,
      ...(channel === "group" && env.groupId ? { groupId: env.groupId } : {}),
    };
    const ingested = await rt.deps.ingestSenderKeyDistribution(plaintext, ctx);
    if (ingested) {
      if (!opts?.skipAck) {
        await rt.deps.messagesApi.ack(env.id);
      }
      return;
    }
  }
  // Own-device sync is only ever accepted from our own devices on the direct path without a
  // conversation (processGroupPeerDirectEnvelope); from a contact or a group it is dropped.
  if (isOwnSyncPlaintext(plaintext)) {
    if (!opts?.skipAck) await rt.deps.messagesApi.ack(env.id);
    return;
  }
  if (
    rt.deps.ingestProfileControl &&
    (await rt.deps.ingestProfileControl(plaintext, {
      senderUserId: env.senderUserId,
      senderDeviceId: env.senderDeviceId,
      channel: opts?.channel === "group" ? "group" : "direct",
      groupId: env.groupId ?? undefined,
    }))
  ) {
    if (!opts?.skipAck) await rt.deps.messagesApi.ack(env.id);
    return;
  }
  // P2-07: unknown / future gdot.* control envelopes are consumed silently (never a chat bubble).
  if (isUnknownGdotControlPlaintext(plaintext)) {
    if (!opts?.skipAck) await rt.deps.messagesApi.ack(env.id);
    return;
  }

  // SEC-91 key wiring: learn peer delivery key (obj.dk) strictly from authenticated, non-blocked,
  // accepted 1:1 contacts. Blocked senders and message requests are dropped before dispatchPlaintext.
  const dkChannel = opts?.channel ?? "direct";
  if (
    dkChannel === "direct" &&
    rt.deps.sealedSender &&
    env.senderDeviceId &&
    (!env.senderUserId || env.senderUserId === conversation.peerUserId) &&
    plaintext.startsWith("{")
  ) {
    try {
      const rawObj = JSON.parse(plaintext) as Record<string, unknown>;
      if (rawObj && rawObj.v === 1 && typeof rawObj.dk === "string" && rawObj.dk.length > 0) {
        const dkt = typeof rawObj.dkt === "number" && Number.isFinite(rawObj.dkt) && rawObj.dkt > 0
          ? rawObj.dkt
          : undefined;
        await rt.deps.sealedSender.rememberPeerDeliveryKey(env.senderDeviceId, rawObj.dk, dkt);
      }
    } catch {
      // Ignore malformed JSON / invalid dk.
    }
  }
  const parsed = parseSignalPlaintext(plaintext);

  if ((parsed.kind === "text" || parsed.kind === "media") && parsed.payload.kt && rt.deps.ktGossip) {
    try {
      // Awaited so a fork alert is raised before the message is acked; never fails the message.
      await rt.deps.ktGossip.incoming(parsed.payload.kt, {
        userId: env.senderUserId || conversation.peerUserId,
        deviceId: env.senderDeviceId,
        channel: opts?.channel ?? "direct",
      });
    } catch {
      // KT problems surface as identity alerts, not as lost messages.
    }
  }

  if (isInvalidStructuredPayload(plaintext, parsed)) {
    await insertPlaceholder(rt, conversation, env, opts?.channel === "group" && !!env.groupId);
    if (!opts?.skipAck) await rt.deps.messagesApi.ack(env.id);
    return;
  }

  const isGroupChannel = opts?.channel === "group";
  const disappearing = rt.deps.disappearing ?? null;

  if (parsed.kind === "timer") {
    if (disappearing) {
      // Group timers only over the group channel (sender attested by the relay, admin checked);
      // 1:1 timers only from the contact of this conversation.
      const forGroup = isGroupChannel && !!env.groupId && (!parsed.payload.groupId || parsed.payload.groupId === env.groupId);
      const forDirect = !isGroupChannel && !parsed.payload.groupId;
      if (forGroup || forDirect) {
        await disappearing.applyIncomingTimer(
          parsed.payload,
          { conversationId: conversation.id, isGroup: forGroup },
          { userId: env.senderUserId || conversation.peerUserId, deviceId: env.senderDeviceId },
        );
      }
    }
    if (!opts?.skipAck) await rt.deps.messagesApi.ack(env.id);
    return;
  }

  // Round 6: a message that already disappeared here never comes back on a re-delivery.
  if (disappearing && (parsed.kind === "text" || parsed.kind === "media" || parsed.kind === "legacy-text")) {
    const clientId = parsed.kind === "legacy-text" ? undefined : parsed.payload.clientMessageId;
    if (await disappearing.isGone({ serverEnvelopeId: env.id, clientId })) {
      if (!opts?.skipAck) await rt.deps.messagesApi.ack(env.id);
      return;
    }
  }
  const ttlSec = expiryOf(parsed);
  // Phase 3 round 1: the relay fans our own group messages out to our other devices; such a
  // copy is OUR message (outgoing, no unread, sent-time disappearing rules), not someone else's.
  const selfId = isGroupChannel ? ((await rt.deps.localUserId?.()) ?? null) : null;
  const fromOwnDevice = isGroupChannel && !!selfId && !!env.groupId && env.senderUserId === selfId;

  if (parsed.kind === "media") {
    if (!rt.deps.mediaTransfer) {
      // Transient — leave on server if not yet acked.
      if (!opts?.skipAck) return;
      throw new Error("Media transfer is not initialized");
    }
    const existedBefore =
      Boolean(await rt.deps.messageStore.getByServerEnvelopeId(env.id)) ||
      (parsed.payload.clientMessageId
        ? Boolean(await rt.deps.messageStore.getByClientId(parsed.payload.clientMessageId))
        : false);
    await rt.deps.mediaTransfer.ingestIncomingMedia({
      conversation,
      payload: parsed.payload,
      senderDeviceId: env.senderDeviceId,
      senderUserId: env.senderUserId,
      serverEnvelopeId: env.id,
      createdAt: Date.parse(env.createdAt) || rt.clock(),
      messageType: (env.messageType === 4 ? 4 : env.messageType) as 2 | 3 | 4,
      ...(fromOwnDevice ? { ownCopy: { isGroup: true } } : {}),
    });
    const row = await rt.deps.messageStore.getByServerEnvelopeId(env.id);
    if (disappearing && ttlSec > 0) {
      if (row && row.direction === "incoming") {
        await disappearing.trackIncoming({ id: row.id, conversationId: row.conversationId, isGroup: isGroupChannel }, ttlSec, rt.clock());
      } else if (row && fromOwnDevice) {
        await disappearing.trackOutgoing({ id: row.id, conversationId: row.conversationId, isGroup: true }, ttlSec, row.createdAt);
      }
    }
    if (row && isGroupChannel && env.groupId) {
      await touchGroupPreview(rt, env.groupId, mediaLabel(parsed.payload.kind), row.createdAt);
    }
    if (row) await applyParkedReads(rt, row);
    // Decision 4: our own devices always fetch media we sent (the relay keeps it for them).
    // Skip auto-download if a parked own-device read notice already expired and purged this message.
    const stillPresent = !row || (await rt.deps.messageStore.getById(row.id)) !== null;
    if (!existedBefore && !fromOwnDevice && row && row.direction === "incoming" && stillPresent && rt.deps.onIncomingMessage) {
      try {
        const target =
          isGroupChannel && env.groupId
            ? { kind: "group" as const, id: env.groupId }
            : { kind: "conversation" as const, id: conversation.id };
        await rt.deps.onIncomingMessage(target);
      } catch {
        // Notification errors must never drop or re-queue a decrypted message.
      }
    }
    if (!opts?.skipAck) await rt.deps.messagesApi.ack(env.id);
    if (fromOwnDevice || stillPresent) {
      const groupId = isGroupChannel && env.groupId ? env.groupId : null;
      let accepted = true;
      if (groupId) {
        const group = await rt.deps.groupStore?.getGroup(groupId).catch(() => null);
        accepted = !!group && group.inviteState !== "pending";
      }
      const allowed = await shouldAutoDownloadIncoming({
        policy: useMediaStore.getState().autoDownloadPolicy,
        fromOwnDevice,
        accepted,
      });
      if (allowed) {
        void rt.deps.mediaTransfer.downloadAttachment(
          parsed.payload.attachmentId,
        );
      }
    }
    return;
  }

  if (parsed.kind === "receipt") {
    await applyIncomingReceipt(rt, 
      conversation,
      parsed.payload,
      env.senderUserId,
      env.senderDeviceId,
    );
    if (!opts?.skipAck) await rt.deps.messagesApi.ack(env.id);
    return;
  }

  if (parsed.kind === "reaction") {
    await applyIncomingReaction(rt, 
      conversation,
      env.senderUserId || conversation.peerUserId,
      parsed.payload.op,
      parsed.payload.emoji,
      parsed.payload.targetServerEnvelopeId,
      parsed.payload.targetClientMessageId,
    );
    if (!opts?.skipAck) await rt.deps.messagesApi.ack(env.id);
    return;
  }

  if (parsed.kind === "group_control") {
    if (env.groupId) {
      await applyIncomingGroupControl(rt, 
        env.groupId,
        env.senderUserId,
        parsed.payload,
        env.id,
      );
    }
    if (!opts?.skipAck) await rt.deps.messagesApi.ack(env.id);
    return;
  }

  if (parsed.kind !== "text" && parsed.kind !== "legacy-text") {
    if (!opts?.skipAck) await rt.deps.messagesApi.ack(env.id);
    return;
  }
  const text = parsed.kind === "text" ? parsed.payload.text : parsed.text;
  const clientMessageId =
    parsed.kind === "text" ? parsed.payload.clientMessageId : undefined;

  // Dedupe resends after session reset or ack-429 retry by server envelope id or client message id.
  const existingByEnvelope = env.id
    ? await rt.deps.messageStore.getByServerEnvelopeId(env.id)
    : null;
  if (existingByEnvelope) {
    if (clientMessageId && !env.groupId) {
      await maybeSendDeliveryReceipt(rt, conversation, [clientMessageId], env.groupId);
    }
    if (!opts?.skipAck) await rt.deps.messagesApi.ack(env.id);
    return;
  }
  if (clientMessageId) {
    const existing = await rt.deps.messageStore.getByClientId(clientMessageId);
    if (existing) {
      // Group texts carry a client id since the round 9 flake fix; keep group receipts as they were (none on delivery).
      if (!env.groupId) await maybeSendDeliveryReceipt(rt, conversation, [clientMessageId], env.groupId);
      if (!opts?.skipAck) await rt.deps.messagesApi.ack(env.id);
      return;
    }
  }

  if (fromOwnDevice && env.groupId) {
    await insertOwnOutgoingText(rt, {
      conversationId: env.groupId,
      isGroup: true,
      text,
      clientId: clientMessageId,
      createdAt: Date.parse(env.createdAt) || rt.clock(),
      ttlSec,
      env,
      selfId: selfId!,
    });
    if (!opts?.skipAck) await rt.deps.messagesApi.ack(env.id);
    return;
  }

  const msg: LocalMessage = {
    id: randomUUID(),
    clientId: clientMessageId ?? randomUUID(),
    conversationId: conversation.id,
    direction: "incoming",
    kind: "text",
    plaintext: text,
    messageType: (env.messageType === 4 ? 4 : env.messageType) as 2 | 3 | 4,
    status: "delivered",
    senderDeviceId: env.senderDeviceId,
    senderUserId: env.senderUserId,
    serverEnvelopeId: env.id,
    createdAt: Date.parse(env.createdAt) || rt.clock(),
  };
  await rt.deps.messageStore.insert(msg);
  if (disappearing && ttlSec > 0) {
    await disappearing.trackIncoming({ id: msg.id, conversationId: msg.conversationId, isGroup: isGroupChannel }, ttlSec, rt.clock());
  }
  const rawIncomingPreview = text.slice(0, 120);
  if (isGroupChannel && env.groupId) {
    // Group previews live in local_groups, not in the 1:1 conversations table.
    const storedGroupPreview = disappearing && ttlSec > 0
      ? await disappearing.sealPreviewIfExpiring(env.groupId, rawIncomingPreview, msg.id)
      : rawIncomingPreview;
    await touchGroupPreview(rt, env.groupId, storedGroupPreview, msg.createdAt);
  } else {
    const storedDirectPreview = disappearing && ttlSec > 0
      ? await disappearing.sealPreviewIfExpiring(conversation.id, rawIncomingPreview, msg.id)
      : rawIncomingPreview;
    await rt.deps.conversationStore.upsert({
      ...conversation,
      lastMessagePreview: storedDirectPreview,
      lastMessageAt: msg.createdAt,
      unreadCount: conversation.unreadCount + 1,
    });
  }
  await applyParkedReads(rt, msg);
  const stillPresent =
    ttlSec > 0 ? (await rt.deps.messageStore.getById(msg.id)) !== null : true;
  if (stillPresent && rt.deps.onIncomingMessage) {
    try {
      const target =
        isGroupChannel && env.groupId
          ? { kind: "group" as const, id: env.groupId }
          : { kind: "conversation" as const, id: conversation.id };
      await rt.deps.onIncomingMessage(target);
    } catch {
      // Notification errors must never drop or re-queue a decrypted message.
    }
  }
  if (clientMessageId && !env.groupId) {
    await maybeSendDeliveryReceipt(rt, conversation, [clientMessageId], env.groupId);
  }
  if (!opts?.skipAck) await rt.deps.messagesApi.ack(env.id);
}
