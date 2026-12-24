import type { MessageEnvelopeDto } from "@/lib/api/api-types";
import { randomUUID } from "@/lib/crypto/random-id";
import type { LocalMessage } from "@/lib/db/types";
import {
  clampReadAt,
  clampSentAt,
  parseOwnSync,
  type ReadSyncItem,
  type SentTranscript,
} from "@/lib/protocol/own-sync";

import { expiryOf, parseSignalPlaintext } from "@/lib/protocol/payload";
import { applyIncomingReaction } from "./reactions-receipts";
import { OWN_SYNC_PARK_TTL_MS, type InboundRuntime } from "./types";
import { touchGroupPreview } from "./verify";

export async function handleOwnSync(
  rt: InboundRuntime,
  plaintext: string, env: MessageEnvelopeDto, selfId: string): Promise<"done" | "retry"> {
  const parsed = parseOwnSync(plaintext);
  if (!parsed) return "done";
  if (parsed.kind === "sent") return ingestSentTranscript(rt, parsed.payload, env, selfId);
  await applyReadSync(rt, parsed.payload.items);
  return "done";
}

export async function ingestSentTranscript(
  rt: InboundRuntime,
  t: SentTranscript, env: MessageEnvelopeDto, selfId: string): Promise<"done" | "retry"> {
  if (t.to.toLowerCase() === selfId.toLowerCase()) return "done";
  const inner = parseSignalPlaintext(t.inner);
  if (inner.kind !== "text" && inner.kind !== "legacy-text" && inner.kind !== "media" && inner.kind !== "reaction") {
    return "done";
  }
  if (inner.kind === "media" && !rt.deps.mediaTransfer) return "retry";
  const now = rt.clock();
  const sentAt = clampSentAt(t.ts, Date.parse(env.createdAt) || now, now);
  const clientId = inner.kind === "legacy-text" || inner.kind === "reaction" ? undefined : inner.payload.clientMessageId;
  const ttlSec = expiryOf(inner);
  const disappearing = rt.deps.disappearing ?? null;
  if (inner.kind !== "reaction") {
    // Already here (a resend), already disappeared here, or already expired: nothing to show.
    if (clientId && (await rt.deps.messageStore.getByClientId(clientId))) return "done";
    if (disappearing && (await disappearing.isGone({ serverEnvelopeId: env.id, clientId }))) return "done";
    if (ttlSec > 0 && sentAt + ttlSec * 1000 <= now) return "done";
  }

  let conversation = await rt.deps.conversationStore.getByPeer(t.to);
  if (!conversation) {
    // A chat we started on another device: we sent the first message, so no consent is needed.
    const deviceId = (await rt.deps.resolvePeerDeviceId?.(t.to)) ?? null;
    if (!deviceId) return "done";
    const username = (await rt.deps.resolveUsername?.(t.to)) ?? t.to.slice(0, 8);
    conversation = {
      id: randomUUID(),
      peerUserId: t.to,
      peerUsername: username,
      peerDeviceId: deviceId,
      lastMessagePreview: "",
      lastMessageAt: 0,
      unreadCount: 0,
    };
    await rt.deps.conversationStore.upsert(conversation);
  }

  if (inner.kind === "reaction") {
    await applyIncomingReaction(rt, 
      conversation,
      selfId,
      inner.payload.op,
      inner.payload.emoji,
      inner.payload.targetServerEnvelopeId,
      inner.payload.targetClientMessageId,
    );
    return "done";
  }

  if (inner.kind === "media") {
    await rt.deps.mediaTransfer!.ingestIncomingMedia({
      conversation,
      payload: inner.payload,
      senderDeviceId: env.senderDeviceId,
      senderUserId: selfId,
      serverEnvelopeId: env.id,
      createdAt: sentAt,
      messageType: (env.messageType === 3 ? 3 : 2) as 2 | 3,
      ownCopy: { isGroup: false },
    });
    const row = await rt.deps.messageStore.getByServerEnvelopeId(env.id);
    if (row && disappearing && ttlSec > 0) {
      await disappearing.trackOutgoing({ id: row.id, conversationId: row.conversationId, isGroup: false }, ttlSec, row.createdAt);
    }
    if (row) await applyParkedReceipts(rt, row);
    // Decision 4: our own devices always fetch media we sent.
    void rt.deps.mediaTransfer!.downloadAttachment(inner.payload.attachmentId).catch(() => undefined);
    return "done";
  }

  await insertOwnOutgoingText(rt, {
    conversationId: conversation.id,
    isGroup: false,
    text: inner.kind === "text" ? inner.payload.text : inner.text,
    clientId,
    createdAt: sentAt,
    ttlSec,
    env,
    selfId,
  });
  return "done";
}


export async function insertOwnOutgoingText(
  rt: InboundRuntime,
  p: {
  conversationId: string;
  isGroup: boolean;
  text: string;
  clientId?: string;
  createdAt: number;
  ttlSec: number;
  env: MessageEnvelopeDto;
  selfId: string;
}): Promise<void> {
  const msg: LocalMessage = {
    id: randomUUID(),
    clientId: p.clientId ?? randomUUID(),
    conversationId: p.conversationId,
    direction: "outgoing",
    kind: "text",
    plaintext: p.text,
    messageType: (p.env.messageType === 4 ? 4 : p.env.messageType === 3 ? 3 : 2) as 2 | 3 | 4,
    status: "sent",
    senderDeviceId: p.env.senderDeviceId,
    senderUserId: p.selfId,
    serverEnvelopeId: p.env.id,
    createdAt: p.createdAt,
  };
  await rt.deps.messageStore.insert(msg);
  if (rt.deps.disappearing && p.ttlSec > 0) {
    await rt.deps.disappearing.trackOutgoing({ id: msg.id, conversationId: msg.conversationId, isGroup: p.isGroup }, p.ttlSec, p.createdAt);
  }
  if (p.isGroup) {
    await touchGroupPreview(rt, p.conversationId, p.text, p.createdAt);
  } else {
    const fresh = await rt.deps.conversationStore.getById(p.conversationId);
    if (fresh && p.createdAt >= fresh.lastMessageAt) {
      await rt.deps.conversationStore.upsert({
        ...fresh,
        lastMessagePreview: p.text.slice(0, 120),
        lastMessageAt: p.createdAt,
      });
    }
  }
  await applyParkedReceipts(rt, msg);
}

export async function applyParkedReceipts(
  rt: InboundRuntime,
  msg: LocalMessage): Promise<void> {
  const store = rt.deps.ownSyncStore;
  if (!store || msg.direction !== "outgoing") return;
  const rows = await store.takeParked(
    ["rcpt:" + msg.clientId, "rcpt_read:" + msg.clientId],
    rt.clock(),
  );
  if (rows.length === 0) return;
  const hasRead = rows.some(
    (r) => (r.data as { kind?: string } | null)?.kind === "read",
  );
  if (hasRead && msg.status !== "read") {
    await rt.deps.messageStore.updateStatus(msg.id, "read");
    rt.deps.onMessageDelivered?.(msg.conversationId, msg.id);
  } else if (!hasRead && msg.status !== "delivered" && msg.status !== "read") {
    await rt.deps.messageStore.updateStatus(msg.id, "delivered");
    rt.deps.onMessageDelivered?.(msg.conversationId, msg.id);
  }
}


export async function applyParkedReads(
  rt: InboundRuntime,
  msg: LocalMessage): Promise<void> {
  const store = rt.deps.ownSyncStore;
  if (!store || msg.direction !== "incoming") return;
  const rows = await store.takeParked(["read:" + msg.clientId], rt.clock());
  for (const r of rows) {
    const item = r.data as Partial<ReadSyncItem>;
    if (typeof item.c !== "string" || typeof item.a !== "number") continue;
    if (!(await readItemMatches(rt, { c: item.c, g: item.g === true, s: item.s, m: msg.clientId, a: item.a }, msg))) continue;
    await applyReads(rt, [{ message: msg, readAtMs: clampReadAt(item.a, msg.createdAt, rt.clock()) }], { isGroup: item.g === true });
  }
}

export async function readItemMatches(
  rt: InboundRuntime,
  item: ReadSyncItem, msg: LocalMessage): Promise<boolean> {
  if (msg.direction !== "incoming") return false;
  if (item.s && msg.senderUserId && item.s !== msg.senderUserId) return false;
  if (item.g) return msg.conversationId === item.c;
  const conv = await rt.deps.conversationStore.getById(msg.conversationId);
  return !!conv && conv.peerUserId === item.c;
}

export async function applyReadSync(
  rt: InboundRuntime,
  items: ReadSyncItem[]): Promise<void> {
  const store = rt.deps.ownSyncStore;
  if (!store) return;
  const now = rt.clock();
  const direct: { message: LocalMessage; readAtMs: number }[] = [];
  const group: { message: LocalMessage; readAtMs: number }[] = [];
  for (const item of items) {
    const msg = await rt.deps.messageStore.getByClientId(item.m);
    if (!msg) {
      await store.park({ key: "read:" + item.m, kind: "read", data: { ...item }, expiresAt: now + OWN_SYNC_PARK_TTL_MS });
      continue;
    }
    if (!(await readItemMatches(rt, item, msg))) continue;
    (item.g ? group : direct).push({ message: msg, readAtMs: clampReadAt(item.a, msg.createdAt, now) });
  }
  if (direct.length) await applyReads(rt, direct, { isGroup: false });
  if (group.length) await applyReads(rt, group, { isGroup: true });
}

/**
 * Phase 3 round 1: mark incoming messages read (here or because another own device read them):
 * the read mark, the disappearing clock from the real read time, and the 1:1 unread badge.
 * Returns the messages that were not read before (idempotent).
 */
export async function applyReads(
  rt: InboundRuntime,
  
  entries: readonly { message: LocalMessage; readAtMs: number }[],
  opts: { isGroup: boolean },
): Promise<LocalMessage[]> {
  const store = rt.deps.ownSyncStore;
  const incoming = entries.filter((e) => e.message.direction === "incoming" && e.message.kind !== "system");
  if (!store || incoming.length === 0) return [];
  const freshIds = new Set(
    await store.markRead(
      incoming.map((e) => ({ messageId: e.message.id, conversationId: e.message.conversationId, readAtMs: e.readAtMs })),
    ),
  );
  const disappearing = rt.deps.disappearing;
  if (disappearing) {
    const byTime = new Map<number, string[]>();
    for (const e of incoming) {
      const list = byTime.get(e.readAtMs) ?? [];
      list.push(e.message.id);
      byTime.set(e.readAtMs, list);
    }
    for (const [at, ids] of byTime) await disappearing.markDisplayed(ids, at);
  }
  const fresh = incoming.filter((e) => freshIds.has(e.message.id)).map((e) => e.message);
  if (!opts.isGroup) {
    const byConversation = new Map<string, number>();
    for (const m of fresh) byConversation.set(m.conversationId, (byConversation.get(m.conversationId) ?? 0) + 1);
    for (const [conversationId, n] of byConversation) {
      const conv = await rt.deps.conversationStore.getById(conversationId);
      if (!conv) continue;
      const unread = store.exactUnread ? await store.countUnread(conversationId) : Math.max(0, conv.unreadCount - n);
      if (unread !== conv.unreadCount) await rt.deps.conversationStore.upsert({ ...conv, unreadCount: unread });
    }
  }
  if (fresh.length > 0) rt.deps.onReadStateChanged?.([...new Set(fresh.map((m) => m.conversationId))]);
  return fresh;
}
