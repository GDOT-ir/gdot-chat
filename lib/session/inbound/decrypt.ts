import type { MessageEnvelopeDto } from "@/lib/api/api-types";
import { base64ToBytes, bytesToText, textToBytes } from "@/lib/crypto/encoding";
import { randomUUID } from "@/lib/crypto/random-id";
import { UNAUTHORIZED_MEMBER_TEXT } from "@/lib/identity/group-membership";
import type { ControlPlaintextContext } from "@/lib/session/group-sender-key-service";
import type { QuarantinedEnvelope } from "@/lib/db/envelope-quarantine-store";
import type { Conversation } from "@/lib/db/types";
import { isQuietDbCancel } from "@/lib/db/db-errors";
import { isOwnSyncPlaintext } from "@/lib/protocol/own-sync";
import { parseSignalPlaintext } from "@/lib/protocol/payload";

import { classifyDecryptError, shouldRequestSessionReset } from "./classify-decrypt-error";
import { GROUP_MISSING_KEY_MAX_HOLD_MS, MESSAGE_REQUEST_TTL_MS } from "./constants";
import { dispatchPlaintext } from "./dispatch";
import { handleOwnSync } from "./own-sync";
import { applyIncomingReceipt, insertPlaceholder } from "./reactions-receipts";
import { PREDECRYPTED_QUARANTINE_MESSAGE_TYPE, type InboundRuntime } from "./types";
import { emitMessageRequestsChanged, maybeSendSessionReset } from "./verify";

export async function decryptQuarantined(
  rt: InboundRuntime,
  
  row: QuarantinedEnvelope,
  conversation: Conversation,
): Promise<void> {
  if (
    row.messageType === PREDECRYPTED_QUARANTINE_MESSAGE_TYPE &&
    row.ciphertext.length > 0
  ) {
    await dispatchPlaintext(rt, 
      {
        id: row.serverEnvelopeId,
        senderDeviceId: row.senderDeviceId,
        senderUserId: row.senderUserId ?? conversation.peerUserId,
        messageType: 2,
        ciphertextBase64: "",
        createdAt: new Date(row.createdAt).toISOString(),
      },
      conversation,
      bytesToText(row.ciphertext),
      { skipAck: true },
    );
    await rt.deps.quarantineStore.updateStatus(
      row.id,
      "processed",
      rt.clock(),
    );
    return;
  }
  if (row.ciphertext.length === 0) {
    await rt.deps.quarantineStore.updateStatus(
      row.id,
      "processed",
      rt.clock(),
    );
    return;
  }
  if (row.messageType !== 2 && row.messageType !== 3) {
    await insertPlaceholder(rt, conversation, {
      id: row.serverEnvelopeId,
      senderDeviceId: row.senderDeviceId,
      senderUserId: row.senderUserId ?? conversation.peerUserId,
      messageType: row.messageType,
      createdAt: new Date(row.createdAt).toISOString(),
    });
    await rt.deps.quarantineStore.updateStatus(
      row.id,
      "processed",
      rt.clock(),
    );
    return;
  }
  try {
    const plaintext = await rt.deps.signalService.decryptIncoming(
      conversation.peerUserId,
      row.senderDeviceId,
      row.messageType,
      row.ciphertext,
    );
    await dispatchPlaintext(rt, 
      {
        id: row.serverEnvelopeId,
        senderDeviceId: row.senderDeviceId,
        senderUserId: row.senderUserId ?? conversation.peerUserId,
        messageType: row.messageType,
        ciphertextBase64: "",
        createdAt: new Date(row.createdAt).toISOString(),
      },
      conversation,
      plaintext,
      { skipAck: true },
    );
    await rt.deps.quarantineStore.updateStatus(
      row.id,
      "processed",
      rt.clock(),
    );
  } catch (e) {
    const trust = await rt.deps.signalService.getIdentityTrust(
      conversation.peerUserId,
    );
    const kind = classifyDecryptError(e, { keyChanged: trust.keyChanged });
    if (kind === "needs_user") {
      // Keep quarantined until user accepts again.
      return;
    }
    if (kind === "transient") {
      return;
    }
    await insertPlaceholder(rt, conversation, {
      id: row.serverEnvelopeId,
      senderDeviceId: row.senderDeviceId,
      senderUserId: row.senderUserId ?? conversation.peerUserId,
      messageType: row.messageType,
      createdAt: new Date(row.createdAt).toISOString(),
    });
    await rt.deps.quarantineStore.updateStatus(
      row.id,
      "processed",
      rt.clock(),
    );
  }
}


/**
 * 1:1 envelope from a group co-member with no conversation: decrypt, consume
 * sender-key control and group receipts; anything else becomes a normal
 * message request (stored pre-decrypted, never auto-accepted).
 */
export async function processGroupPeerDirectEnvelope(
  rt: InboundRuntime,
  
  env: MessageEnvelopeDto,
  preDecryptedPlaintext?: string,
): Promise<void> {
  const conversation: Conversation = {
    id: `group-peer:${env.senderUserId}`,
    peerUserId: env.senderUserId,
    peerUsername: env.senderUserId.slice(0, 8),
    peerDeviceId: env.senderDeviceId,
    lastMessagePreview: "",
    lastMessageAt: 0,
    unreadCount: 0,
  };
  let plaintext: string;
  if (preDecryptedPlaintext !== undefined) {
    plaintext = preDecryptedPlaintext;
  } else {
    let ciphertext: Uint8Array;
    try {
      ciphertext = base64ToBytes(env.ciphertextBase64);
    } catch {
      await rt.deps.messagesApi.ack(env.id);
      return;
    }
    if (env.messageType !== 2 && env.messageType !== 3) {
      await rt.deps.messagesApi.ack(env.id);
      return;
    }
    try {
      plaintext = await rt.deps.signalService.decryptIncoming(
        env.senderUserId,
        env.senderDeviceId,
        env.messageType,
        ciphertext,
      );
    } catch (e) {
      if (isQuietDbCancel(e)) return;
      const trust = await rt.deps.signalService.getIdentityTrust(env.senderUserId);
      const kind = classifyDecryptError(e, { keyChanged: trust.keyChanged });
      const errorName = e instanceof Error ? e.name : "Error";
      if (kind === "transient") {
        const attempt = await rt.deps.attemptStore.recordAttempt(
          env.id,
          kind,
          errorName,
          rt.clock(),
        );
        if (!rt.deps.attemptStore.isExhausted(attempt, rt.clock())) return;
      }
      rt.deps.logFailure?.({ envelopeId: env.id, errorClass: "permanent", errorName });
      if (shouldRequestSessionReset(e)) {
        await maybeSendSessionReset(rt, env.senderDeviceId, rt.clock());
      }
      await rt.deps.attemptStore.clear(env.id);
      await rt.deps.messagesApi.ack(env.id);
      return;
    }
  }
  await rt.deps.attemptStore.clear(env.id);

  const ctx: ControlPlaintextContext = {
    senderUserId: env.senderUserId,
    senderDeviceId: env.senderDeviceId,
    channel: "direct",
  };
  if (rt.deps.ingestOwnDeviceControl && (await rt.deps.ingestOwnDeviceControl(plaintext, ctx))) {
    await rt.deps.messagesApi.ack(env.id);
    return;
  }
  if (rt.deps.ingestSenderKeyDistribution && (await rt.deps.ingestSenderKeyDistribution(plaintext, ctx))) {
    await rt.deps.messagesApi.ack(env.id);
    return;
  }
  if (rt.deps.ingestProfileControl && (await rt.deps.ingestProfileControl(plaintext, ctx))) {
    await rt.deps.messagesApi.ack(env.id);
    return;
  }
  // Phase 3 round 1: sent transcripts and read notices. Accepted only on this direct channel,
  // only from OUR OWN account (the Signal session address we decrypted with — the device gate
  // already refused anything not ACTIVE in our verified, MIK-pinned list) and never from this
  // device. Anything else claiming to be sync is consumed and dropped.
  if (isOwnSyncPlaintext(plaintext)) {
    const self = (await rt.deps.localUserId?.()) ?? null;
    const myDevice = (await rt.deps.localDeviceId?.()) ?? null;
    if (self && self === env.senderUserId && env.senderDeviceId !== myDevice && rt.deps.ownSyncStore) {
      const outcome = await handleOwnSync(rt, plaintext, env, self);
      if (outcome === "retry") return; // e.g. media service not ready yet: leave on the server
    }
    await rt.deps.messagesApi.ack(env.id);
    return;
  }
  const parsed = parseSignalPlaintext(plaintext);
  if (parsed.kind === "timer") {
    // Only our own other devices may tell us a 1:1 chat's timer on this path.
    const self = (await rt.deps.localUserId?.()) ?? null;
    if (self && self === env.senderUserId && parsed.payload.peerUserId && rt.deps.disappearing) {
      const chat = await rt.deps.conversationStore.getByPeer(parsed.payload.peerUserId);
      if (chat) {
        await rt.deps.disappearing.applyIncomingTimer(
          parsed.payload,
          { conversationId: chat.id, isGroup: false },
          { userId: env.senderUserId, deviceId: env.senderDeviceId },
        );
      }
    }
    await rt.deps.messagesApi.ack(env.id);
    return;
  }
  // A receipt is never user-visible content: apply group receipts from members, drop the rest
  // (e.g. delivery receipts our own other devices send for control traffic) — never a request.
  if (parsed.kind === "receipt") {
    const members = parsed.payload.groupId
      ? await rt.deps.groupStore?.listMembers(parsed.payload.groupId, true)
      : undefined;
    if (parsed.payload.groupId && members?.some((m) => m.userId === env.senderUserId)) {
      await applyIncomingReceipt(rt, 
        conversation,
        parsed.payload,
        env.senderUserId,
        env.senderDeviceId,
      );
    }
    await rt.deps.messagesApi.ack(env.id);
    return;
  }
  // Our own other devices are never "strangers": unknown content from them is dropped.
  const self = (await rt.deps.localUserId?.()) ?? null;
  if (self && self === env.senderUserId) {
    await rt.deps.messagesApi.ack(env.id);
    return;
  }
  // Ordinary 1:1 content from a non-contact → message request (consent still required).
  const now = rt.clock();
  let username: string | undefined;
  if (rt.deps.resolveUsername) {
    username = (await rt.deps.resolveUsername(env.senderUserId)) ?? undefined;
  }
  await rt.deps.quarantineStore.upsertPending({
    serverEnvelopeId: env.id,
    senderDeviceId: env.senderDeviceId,
    senderUserId: env.senderUserId,
    senderUsername: username,
    kind: "message_request",
    messageType: PREDECRYPTED_QUARANTINE_MESSAGE_TYPE,
    ciphertext: textToBytes(plaintext),
    errorClass: "message_request",
    errorName: "unknown_sender",
    createdAt: now,
    expiresAt: now + MESSAGE_REQUEST_TTL_MS,
  });
  emitMessageRequestsChanged(rt);
  rt.deps.logFailure?.({
    envelopeId: env.id,
    errorClass: "message_request",
    errorName: "unknown_sender",
  });
  await rt.deps.messagesApi.ack(env.id);
}

export async function processGroupEnvelope(
  rt: InboundRuntime,
  env: MessageEnvelopeDto): Promise<void> {
  const groupId = env.groupId!;
  if (rt.deps.groupStore) {
    const members = await rt.deps.groupStore.listMembers(groupId, false);
    const row = members.find((m) => m.userId === env.senderUserId);
    if (row?.authState === "quarantine") {
      const clientId = `unauth:${groupId}:${env.senderUserId}`;
      const existing = await rt.deps.messageStore.getByClientId(clientId);
      if (!existing) {
        await rt.deps.conversationStore.ensureGroupAnchor?.(groupId);
        const now = rt.clock();
        await rt.deps.messageStore.insert({
          id: randomUUID(),
          clientId,
          conversationId: groupId,
          direction: "incoming",
          kind: "text",
          plaintext: UNAUTHORIZED_MEMBER_TEXT,
          status: "delivered",
          senderDeviceId: "system",
          senderUserId: env.senderUserId,
          serverEnvelopeId: env.id,
          createdAt: now,
        });
        await rt.deps.groupStore.touchPreview(groupId, UNAUTHORIZED_MEMBER_TEXT, now);
      }
      await rt.deps.attemptStore.clear(env.id);
      await rt.deps.messagesApi.ack(env.id);
      return;
    }
  }
  if (!rt.deps.decryptGroupCiphertext) {
    return;
  }
  const result = await rt.deps.decryptGroupCiphertext({
    groupId,
    senderUserId: env.senderUserId,
    senderDeviceId: env.senderDeviceId,
    ciphertextBase64: env.ciphertextBase64,
  });
  if (result === "missing_key") {
    // Held on the server until the sender's key arrives — but not forever.
    const now = rt.clock();
    const attempt = await rt.deps.attemptStore.recordAttempt(env.id, "missing_key", "missing_key", now);
    if (now - attempt.firstAttemptAt < GROUP_MISSING_KEY_MAX_HOLD_MS) return;
    rt.deps.logFailure?.({ envelopeId: env.id, errorClass: "permanent", errorName: "missing_key" });
    await rt.deps.attemptStore.clear(env.id);
    await rt.deps.messagesApi.ack(env.id);
    return;
  }
  if (result === "failed") {
    await rt.deps.attemptStore.clear(env.id);
    await rt.deps.messagesApi.ack(env.id);
    return;
  }
  await rt.deps.attemptStore.clear(env.id);
  // Group messages are stored with conversation_id = group id; the foreign key needs a parent
  // row. Use the group's anchor (peer_user_id "group:<id>"), never a row keyed by the sender —
  // that collided with UNIQUE(peer_user_id) when the sender also had a 1:1 chat.
  await rt.deps.conversationStore.ensureGroupAnchor?.(groupId);
  const conversation: Conversation = {
    id: groupId,
    peerUserId: env.senderUserId,
    peerUsername: env.senderUserId.slice(0, 8),
    peerDeviceId: env.senderDeviceId,
    lastMessagePreview: result.text.slice(0, 80),
    lastMessageAt: rt.clock(),
    unreadCount: 0,
  };
  await dispatchPlaintext(rt, env, conversation, result.text, { channel: "group" });
}
