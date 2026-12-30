import { devWarn } from "@/lib/ui/logger";
import type { MessageEnvelopeDto } from "@/lib/api/api-types";
import { base64ToBytes, textToBytes } from "@/lib/crypto/encoding";
import { randomUUID } from "@/lib/crypto/random-id";
import type { BlockedSender } from "@/lib/db/blocked-sender-store";
import type { Conversation } from "@/lib/db/types";

import { classifyDecryptError, shouldRequestSessionReset } from "./classify-decrypt-error";
import { MESSAGE_REQUEST_TTL_MS } from "./constants";
import { decryptQuarantined } from "./decrypt";
import { insertPlaceholder } from "./reactions-receipts";
import { PREDECRYPTED_QUARANTINE_MESSAGE_TYPE, type InboundRuntime } from "./types";
import { emitMessageRequestsChanged, maybeSendSessionReset } from "./verify";

export async function acceptMessageRequestsFromSender(
  rt: InboundRuntime,
  
  quarantineIds: string[],
): Promise<Conversation | null> {
  const idSet = new Set(quarantineIds);
  if (idSet.size === 0) return null;

  const all = await rt.deps.quarantineStore.listPendingMessageRequests();
  const rows = all
    .filter((r) => idSet.has(r.id))
    .sort((a, b) => a.createdAt - b.createdAt);
  if (rows.length === 0) return null;

  let senderUserId: string | undefined;
  let username: string | null = null;
  for (let i = rows.length - 1; i >= 0; i--) {
    if (!senderUserId && rows[i]!.senderUserId) {
      senderUserId = rows[i]!.senderUserId;
    }
    if (!username && rows[i]!.senderUsername) {
      username = rows[i]!.senderUsername!;
    }
  }
  if (!senderUserId) throw new Error("Message request missing sender user");

  if (!username && rt.deps.resolveUsername) {
    username = await rt.deps.resolveUsername(senderUserId);
  }
  username = username ?? "unknown";

  const latestRow = rows[rows.length - 1]!;
  const existing = await rt.deps.conversationStore.getByPeer(senderUserId);
  const conversation: Conversation =
    existing ??
    ({
      id: randomUUID(),
      peerUserId: senderUserId,
      peerUsername: username,
      peerDeviceId: latestRow.senderDeviceId,
      lastMessagePreview: "",
      lastMessageAt: 0,
      unreadCount: 0,
    } satisfies Conversation);

  if (!existing) {
    await rt.deps.conversationStore.upsert(conversation);
  }

  const now = rt.clock();
  for (const row of rows) {
    await rt.deps.quarantineStore.updateStatus(row.id, "accepted", now);
    // Re-process locally (already acked on server).
    await decryptQuarantined(rt, row, conversation);
  }

  emitMessageRequestsChanged(rt);
  if (senderUserId && rt.deps.onMessageRequestAccepted) {
    await rt.deps.onMessageRequestAccepted(senderUserId).catch(() => undefined);
  }
  return conversation;
}

export async function rejectMessageRequestsFromSender(
  rt: InboundRuntime,
  quarantineIds: string[]): Promise<void> {
  const idSet = new Set(quarantineIds);
  if (idSet.size === 0) return;

  const all = rt.deps.quarantineStore.listPendingMessageRequestMetadata
    ? await rt.deps.quarantineStore.listPendingMessageRequestMetadata()
    : await rt.deps.quarantineStore.listPendingMessageRequests();
  const rows = all.filter((r) => idSet.has(r.id));
  if (rows.length === 0) return;

  const now = rt.clock();
  for (const row of rows) {
    await rt.deps.quarantineStore.updateStatus(row.id, "rejected", now);
  }
  emitMessageRequestsChanged(rt);
  // R3-2: rejected requesters may lose profile access → let profile photos rotate.
  if (rt.deps.onMessageRequestRejected) {
    const senders = new Set(rows.map((r) => r.senderUserId).filter((u): u is string => !!u));
    for (const uid of senders) await rt.deps.onMessageRequestRejected(uid).catch(() => undefined);
  }
}

export async function blockSender(
  rt: InboundRuntime,
  input: {
  senderUserId?: string;
  senderDeviceId?: string;
  senderUsername?: string;
  quarantineIds?: string[];
}): Promise<BlockedSender> {
  if (!rt.deps.blockedSenderStore) {
    throw new Error("Blocked sender store not configured");
  }
  const blocked = await rt.deps.blockedSenderStore.block({
    senderUserId: input.senderUserId,
    senderDeviceId: input.senderDeviceId,
    senderUsername: input.senderUsername,
    blockedAtMs: rt.clock(),
  });

  const idSet = new Set(input.quarantineIds ?? []);
  const targetUid = input.senderUserId?.trim().toLowerCase() || null;
  const targetDid = input.senderDeviceId?.trim().toLowerCase() || null;
  const all = rt.deps.quarantineStore.listPendingMessageRequestMetadata
    ? await rt.deps.quarantineStore.listPendingMessageRequestMetadata()
    : await rt.deps.quarantineStore.listPendingMessageRequests();
  const now = rt.clock();
  let rejectedAny = false;
  for (const row of all) {
    const matchesId = idSet.has(row.id);
    const matchesUid =
      targetUid !== null &&
      row.senderUserId?.trim().toLowerCase() === targetUid;
    const matchesDid =
      targetDid !== null &&
      row.senderDeviceId?.trim().toLowerCase() === targetDid;
    if (matchesId || matchesUid || matchesDid) {
      await rt.deps.quarantineStore.updateStatus(row.id, "rejected", now);
      rejectedAny = true;
    }
  }
  if (rejectedAny || idSet.size === 0) {
    emitMessageRequestsChanged(rt);
  }
  return blocked;
}

export async function retryIdentityQuarantine(
  rt: InboundRuntime,
  peerUserId: string): Promise<void> {
  const rows =
    await rt.deps.quarantineStore.listPendingIdentityForPeer(peerUserId);
  for (const row of rows) {
    try {
      const conversation = row.conversationId
        ? await rt.deps.conversationStore.getById(row.conversationId)
        : await rt.deps.conversationStore.getByPeer(peerUserId);
      if (!conversation) {
        continue;
      }
      await decryptQuarantined(rt, row, conversation);
    } catch (e) {
      if (__DEV__) {
        devWarn(
          "[InboundEnvelopeProcessor] identity quarantine retry failed",
          row.serverEnvelopeId,
          e instanceof Error ? e.message : e,
        );
      }
    }
  }
}

export async function handleDecryptFailure(
  rt: InboundRuntime,
  
  env: MessageEnvelopeDto,
  conversation: Conversation,
  ciphertext: Uint8Array,
  error: unknown,
): Promise<void> {
  if (error instanceof Error && error.name === "UnverifiedSenderError" && !(error as { transient?: boolean }).transient) {
    // Step 9: not an active device of the sender's verified list — drop silently (alert raised).
    rt.deps.logFailure?.({ envelopeId: env.id, errorClass: "permanent", errorName: error.name });
    await rt.deps.attemptStore.clear(env.id);
    await rt.deps.messagesApi.ack(env.id);
    return;
  }
  const trust = await rt.deps.signalService.getIdentityTrust(
    conversation.peerUserId,
  );
  let kind = classifyDecryptError(error, { keyChanged: trust.keyChanged });
  const errorName = error instanceof Error ? error.name : "Error";
  const now = rt.clock();

  if (kind === "needs_user") {
    await rt.deps.quarantineStore.upsertPending({
      serverEnvelopeId: env.id,
      senderDeviceId: env.senderDeviceId,
      senderUserId: env.senderUserId || conversation.peerUserId,
      conversationId: conversation.id,
      kind: "identity_key",
      messageType: env.messageType,
      ciphertext,
      errorClass: "needs_user",
      errorName,
      createdAt: now,
    });
    rt.deps.logFailure?.({
      envelopeId: env.id,
      errorClass: "needs_user",
      errorName,
    });
    await rt.deps.messagesApi.ack(env.id);
    return;
  }

  const attempt = await rt.deps.attemptStore.recordAttempt(
    env.id,
    kind,
    errorName,
    now,
  );

  if (kind === "transient" && rt.deps.attemptStore.isExhausted(attempt, now)) {
    kind = "permanent";
  }

  if (kind === "transient") {
    rt.deps.logFailure?.({
      envelopeId: env.id,
      errorClass: "transient",
      errorName,
    });
    // No ack — retry on next pull (caller may apply backoff).
    return;
  }

  // permanent
  if (shouldRequestSessionReset(error)) {
    await maybeSendSessionReset(rt, conversation.peerDeviceId, now);
  }
  await handlePermanentFailure(rt, env, conversation, error, errorName);
}

export async function handlePermanentFailure(
  rt: InboundRuntime,
  
  env: MessageEnvelopeDto,
  conversation: Conversation,
  error: unknown,
  errorName: string,
): Promise<void> {
  const name = error instanceof Error ? error.name : errorName;
  rt.deps.logFailure?.({
    envelopeId: env.id,
    errorClass: "permanent",
    errorName: name,
  });
  await insertPlaceholder(rt, conversation, env);
  await rt.deps.attemptStore.clear(env.id);
  await rt.deps.messagesApi.ack(env.id);
}

export async function quarantineMessageRequest(
  rt: InboundRuntime,
  
  env: MessageEnvelopeDto,
  preDecryptedPlaintext?: string,
): Promise<void> {
  const now = rt.clock();
  let username: string | undefined;
  if (env.senderUserId && rt.deps.resolveUsername) {
    username =
      (await rt.deps.resolveUsername(env.senderUserId)) ?? undefined;
  }
  let ciphertext: Uint8Array;
  let messageType = env.messageType;
  if (preDecryptedPlaintext !== undefined) {
    ciphertext = textToBytes(preDecryptedPlaintext);
    messageType = PREDECRYPTED_QUARANTINE_MESSAGE_TYPE;
  } else {
    try {
      ciphertext = base64ToBytes(env.ciphertextBase64);
    } catch {
      ciphertext = new Uint8Array(0);
    }
  }
  await rt.deps.quarantineStore.upsertPending({
    serverEnvelopeId: env.id,
    senderDeviceId: env.senderDeviceId,
    senderUserId: env.senderUserId || undefined,
    senderUsername: username,
    kind: "message_request",
    messageType,
    ciphertext,
    errorClass: "message_request",
    errorName: "unknown_sender",
    createdAt: now,
    expiresAt: now + MESSAGE_REQUEST_TTL_MS,
  });
  rt.deps.logFailure?.({
    envelopeId: env.id,
    errorClass: "message_request",
    errorName: "unknown_sender",
  });
  emitMessageRequestsChanged(rt);
}
