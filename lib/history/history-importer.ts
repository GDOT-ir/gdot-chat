/**
 * Phase 3 round 1b — writes received history records into this phone's stores.
 *
 * Rules: idempotent by clientMessageId (a message this phone already has is merged — read state,
 * reactions, receipts, the earlier expiry — never duplicated); tombstoned and expired messages are
 * skipped (the expiry is re-checked against this phone's clock); group messages get their group row
 * and anchor first; every row this import CREATES is logged so a cancel can remove it again. Media
 * chunks are checked with the attachment's own key before they are written (same at-rest format as
 * a normal download).
 */
import { randomUUID } from "@/lib/crypto/random-id";

import type { IAttachmentStore } from "@/lib/db/attachment-store";
import type { IConversationStore } from "@/lib/db/conversation-store";
import type { IGroupReceiptStore } from "@/lib/db/group-receipt-store";
import type { IGroupStore, LocalGroupMember } from "@/lib/db/group-store";
import type { IMessageStore } from "@/lib/db/message-store";
import type { IOwnSyncStore } from "@/lib/db/own-sync-store";
import type { IReactionStore } from "@/lib/db/reaction-store";
import type { LocalAttachment, LocalMediaKind, LocalMessage, LocalMessageKind, MessageStatus } from "@/lib/db/types";
import { base64ToBytes } from "@/lib/crypto/encoding";
import { decryptChunk } from "@/lib/crypto/media-aead";
import { cipherChunkByteLength, cipherChunkOffset, cipherFileSize, MEDIA_AT_REST_EXT } from "@/lib/media/media-at-rest";
import type { RandomAccessFile } from "@/lib/media/random-access-file";
import { mediaPreviewLabel } from "@/lib/protocol/payload";
import type { IDisappearingStore } from "@/lib/session/disappearing/disappearing-store";
import { isNewerTimer, tombstoneKeys, type TimerState } from "@/lib/session/disappearing/timer-policy";

import type { ArchiveRecord, AttRec, ConvRec, GroupMemberRec, GroupRec, MsgRec } from "./history-archive";

export type ImportItemKind = "msg" | "att" | "conv" | "group" | "member" | "member_auth" | "member_mik";
export type ImportItem = { kind: ImportItemKind; id: string; extra?: string };

export type HistoryImportDeps = {
  conversationStore: IConversationStore;
  groupStore: IGroupStore;
  messageStore: IMessageStore;
  reactionStore: IReactionStore;
  attachmentStore: IAttachmentStore;
  groupReceiptStore?: IGroupReceiptStore | null;
  ownSyncStore?: IOwnSyncStore | null;
  disappearingStore?: IDisappearingStore | null;
  createOutputFile?: ((attachmentId: string, extension: string, size: number) => Promise<{ file: RandomAccessFile; uri: string }>) | null;
  deleteFile?: ((uri: string) => Promise<void>) | null;
  now: () => number;
  /** Persist rows this import created (for a cancel). Called before the next record is applied. */
  record?: ((items: ImportItem[]) => Promise<void>) | null;
};

export type ImportStats = { messages: number; merged: number; skipped: number; media: number };

const MSG_KINDS: readonly LocalMessageKind[] = ["text", "voice", "video", "image", "file", "system"];
const MEDIA_KINDS: readonly LocalMediaKind[] = ["voice", "video", "image", "file"];
const STATUSES: readonly MessageStatus[] = ["pending", "uploading", "sending", "sent", "delivered", "failed", "downloading", "available", "download_failed"];

/** A message that was on its way on the old phone is "failed" here (nothing resends it automatically). */
function importedStatus(st: string, dir: "incoming" | "outgoing"): MessageStatus {
  const s = (STATUSES as readonly string[]).includes(st) ? (st as MessageStatus) : dir === "incoming" ? "delivered" : "sent";
  if (dir === "outgoing" && (s === "pending" || s === "uploading" || s === "sending")) return "failed";
  if (dir === "incoming" && s === "downloading") return "download_failed";
  return s;
}

export function previewOf(m: Pick<LocalMessage, "kind" | "plaintext">): string {
  if (m.kind === "text" || m.kind === "system") return m.plaintext.slice(0, 120);
  return mediaPreviewLabel(m.kind);
}

/** A group member row from an archive (Round 3 backups carry the signed-membership state too). */
function memberFromRec(groupId: string, m: GroupMemberRec): LocalGroupMember {
  const row: LocalGroupMember = { groupId, userId: m.userId, username: m.username, role: m.role, joinedAt: m.joinedAt, leftAt: m.leftAt };
  if (m.auth === "legacy" || m.auth === "member" || m.auth === "quarantine") row.authState = m.auth;
  if (m.rv === "legacy" || m.rv === "pending" || m.rv === "reviewed") row.reviewState = m.rv;
  if (typeof m.je === "number") row.joinedEpoch = m.je;
  if (typeof m.le === "number") row.leftEpoch = m.le;
  const b64 = (x: unknown) => {
    if (typeof x !== "string") return null;
    try {
      return base64ToBytes(x);
    } catch {
      return null;
    }
  };
  if (m.pin !== undefined) row.pinnedMik = b64(m.pin);
  if (m.mm === true) row.mikMismatch = true;
  if (m.unSrc === "placeholder" || m.unSrc === "self_e2ee" || m.unSrc === "kt_verified" || m.unSrc === "kt_failed") row.usernameSource = m.unSrc;
  if (typeof m.unAt === "number") row.usernameUpdatedAt = m.unAt;
  if (typeof m.sd === "string") row.serverDomain = m.sd;
  return row;
}

type MsgCtx = { id: string; conversationId: string; isNew: boolean; dir: "incoming" | "outgoing" } | null;
type AttCtx = { skip: true } | { skip: false; row: LocalAttachment; file: RandomAccessFile | null; uri: string | null; received: Set<number> } | null;

export class HistoryImporter {
  readonly stats: ImportStats = { messages: 0, merged: 0, skipped: 0, media: 0 };
  private readonly convRecs = new Map<string, ConvRec>();
  private readonly groupRecs = new Map<string, GroupRec>();
  private readonly convMap = new Map<string, string>();
  private readonly readyGroups = new Set<string>();
  readonly touched = new Map<string, boolean>(); // local conversation / group id → isGroup
  private msg: MsgCtx = null;
  private att: AttCtx = null;

  constructor(private readonly d: HistoryImportDeps) {}

  async apply(r: ArchiveRecord): Promise<void> {
    switch (r.k) {
      case "conv":
        this.convRecs.set(r.v.id, r.v);
        return;
      case "group":
        this.groupRecs.set(r.v.id, r.v);
        return;
      case "msg":
        await this.closeAttachment();
        return this.applyMessage(r.v);
      case "att":
        await this.closeAttachment();
        return this.applyAttachment(r.v);
      case "attdata":
        return this.applyChunk(r.index, r.bytes);
      case "ext":
        return; // Round 3 backup records: handled by the backup importer
    }
  }

  private async log(items: ImportItem[]) {
    await this.d.record?.(items);
  }

  private async adoptTimer(conversationId: string, timer: TimerState | undefined) {
    if (!timer || !this.d.disappearingStore) return;
    const cur = await this.d.disappearingStore.getTimer(conversationId);
    if (isNewerTimer(timer, cur)) await this.d.disappearingStore.setTimer(conversationId, timer);
  }

  private async conversationFor(sourceId: string): Promise<string | null> {
    const known = this.convMap.get(sourceId);
    if (known) return known;
    const rec = this.convRecs.get(sourceId);
    if (!rec || rec.peer.startsWith("group:")) return null;
    let conv = await this.d.conversationStore.getByPeer(rec.peer);
    if (!conv) {
      const id = (await this.d.conversationStore.getById(rec.id)) ? randomUUID() : rec.id;
      conv = { id, peerUserId: rec.peer, peerUsername: rec.name, peerDeviceId: rec.pdev, lastMessagePreview: "", lastMessageAt: 0, unreadCount: 0 };
      await this.d.conversationStore.upsert(conv);
      await this.log([{ kind: "conv", id }]);
    }
    await this.adoptTimer(conv.id, rec.timer);
    this.convMap.set(sourceId, conv.id);
    return conv.id;
  }

  private async groupFor(groupId: string): Promise<string | null> {
    if (this.readyGroups.has(groupId)) return groupId;
    const rec = this.groupRecs.get(groupId);
    if (!rec) return null;
    if (!(await this.d.groupStore.getGroup(groupId))) {
      await this.d.groupStore.upsertGroup({
        id: rec.id,
        encryptedMetadata: null,
        title: typeof rec.title === "string" ? rec.title : null,
        titleUpdatedAt: typeof rec.titleAt === "number" ? rec.titleAt : null,
        titleActorUserId: typeof rec.titleBy === "string" ? rec.titleBy : null,
        createdByUserId: rec.by,
        createdAt: rec.at,
        myRole: rec.role,
        lastMessagePreview: "",
        lastMessageAt: 0,
        unreadCount: 0,
      });
      await this.log([{ kind: "group", id: groupId }]);
    }
    const haveRows = new Map((await this.d.groupStore.listMembers(groupId, false)).map((m) => [m.userId, m]));
    for (const m of rec.members) {
      const cur = haveRows.get(m.userId);
      const key = groupId + "\n" + m.userId;
      if (!cur) {
        await this.d.groupStore.upsertMember(memberFromRec(groupId, m));
        if (m.mm === true) await this.d.groupStore.setMemberMik?.(groupId, m.userId, { mismatch: true });
        await this.log([{ kind: "member", id: key }]);
      } else if (m.auth === "quarantine" && (cur.authState ?? "legacy") === "legacy" && this.d.groupStore.setMemberAuth) {
        // Round 3: a quarantine the backup knew about is never lost (only a verified member row wins).
        await this.log([{ kind: "member_auth", id: key, extra: JSON.stringify({ a: cur.authState ?? "legacy", r: cur.reviewState ?? "legacy" }) }]);
        await this.d.groupStore.setMemberAuth(groupId, m.userId, "quarantine", m.rv === "reviewed" ? "reviewed" : "pending");
      }
      if (cur && m.mm === true && !cur.mikMismatch && !cur.acceptedMik && this.d.groupStore.setMemberMik) {
        await this.log([{ kind: "member_mik", id: key }]);
        await this.d.groupStore.setMemberMik(groupId, m.userId, { mismatch: true });
      }
    }
    // The parent row group messages need (migration 020); never a 1:1 chat.
    await this.d.conversationStore.ensureGroupAnchor?.(groupId);
    await this.adoptTimer(groupId, rec.timer);
    this.readyGroups.add(groupId);
    return groupId;
  }

  private async applyMessage(v: MsgRec): Promise<void> {
    this.msg = null;
    const now = this.d.now();
    if (!(MSG_KINDS as readonly string[]).includes(v.kind)) {
      this.stats.skipped++;
      return;
    }
    if (v.exp && v.exp.at <= now) {
      this.stats.skipped++;
      return;
    }
    if (this.d.disappearingStore && (await this.d.disappearingStore.hasTombstone(tombstoneKeys({ serverEnvelopeId: v.env, clientId: v.cid }), now))) {
      this.stats.skipped++;
      return;
    }
    const conversationId = v.g ? await this.groupFor(v.conv) : await this.conversationFor(v.conv);
    if (!conversationId) {
      this.stats.skipped++;
      return;
    }
    this.touched.set(conversationId, v.g);
    const existing = await this.d.messageStore.getByClientId(v.cid);
    if (existing) {
      this.msg = { id: existing.id, conversationId: existing.conversationId, isNew: false, dir: existing.direction };
      await this.mergeExtras(existing.id, existing.conversationId, v, now);
      this.stats.merged++;
      return;
    }
    const m: LocalMessage = {
      id: randomUUID(),
      clientId: v.cid,
      conversationId,
      direction: v.dir,
      kind: v.kind as LocalMessageKind,
      plaintext: v.text,
      status: importedStatus(v.st, v.dir),
      senderDeviceId: v.sdev,
      createdAt: v.at,
    };
    if (v.suser) m.senderUserId = v.suser;
    if (v.env) m.serverEnvelopeId = v.env;
    if (v.mt === 2 || v.mt === 3 || v.mt === 4) m.messageType = v.mt;
    if (v.aid) m.attachmentId = v.aid;
    await this.d.messageStore.insert(m);
    await this.log([{ kind: "msg", id: m.id, extra: JSON.stringify({ g: v.g ? conversationId : null, cid: v.cid }) }]);
    this.stats.messages++;
    this.msg = { id: m.id, conversationId, isNew: true, dir: v.dir };
    await this.mergeExtras(m.id, conversationId, v, now);
  }

  private async mergeExtras(messageId: string, conversationId: string, v: MsgRec, now: number) {
    if (v.read && v.dir === "incoming" && this.d.ownSyncStore) {
      await this.d.ownSyncStore.markRead([{ messageId, conversationId, readAtMs: now }]);
    }
    for (const r of v.rx ?? []) {
      for (const u of r.u) {
        if (typeof u === "string" && typeof r.e === "string" && !(await this.d.reactionStore.userHasReaction(messageId, r.e, u))) {
          await this.d.reactionStore.apply(messageId, r.e, u, "add");
        }
      }
    }
    if (v.g && this.d.groupReceiptStore) {
      for (const r of v.gr ?? []) {
        if (r.k !== "delivered" && r.k !== "read") continue;
        await this.d.groupReceiptStore.upsert({ groupId: conversationId, clientMessageId: v.cid, fromUserId: r.u, fromDeviceId: r.d, kind: r.k, at: r.at });
      }
    }
    if (v.exp && this.d.disappearingStore) {
      const cur = await this.d.disappearingStore.get(messageId);
      // Keep whichever expiry comes first (never extend a message's life).
      if (!cur || v.exp.at < cur.expiresAtMs) {
        await this.d.disappearingStore.track({
          messageId,
          conversationId,
          isGroup: v.g,
          direction: v.dir,
          ttlSec: v.exp.ttl,
          expiresAtMs: v.exp.at,
          ...(v.exp.shown != null ? { displayedAtMs: v.exp.shown } : {}),
        });
      }
    }
  }

  private async applyAttachment(v: AttRec): Promise<void> {
    this.att = null;
    const msg = this.msg;
    if (!msg || !msg.isNew || !(MEDIA_KINDS as readonly string[]).includes(v.kind) || (await this.d.attachmentStore.get(v.aid))) {
      this.att = { skip: true };
      return;
    }
    const now = this.d.now();
    const row: LocalAttachment = {
      attachmentId: v.aid,
      messageId: msg.id,
      kind: v.kind as LocalMediaKind,
      mimeType: v.mime,
      plainSizeBytes: v.size,
      chunkSize: v.cs,
      chunkCount: v.cc,
      mediaKey: base64ToBytes(v.key),
      noncePrefix: base64ToBytes(v.np),
      transferState: v.data ? "downloading" : "failed",
      uploadedChunks: [],
      downloadedChunks: [],
      createdAt: v.at,
      updatedAt: now,
    };
    if (v.name) row.fileName = v.name;
    if (v.thumb) row.thumbnail = base64ToBytes(v.thumb);
    if (v.unchecked) row.metadataUnchecked = true;
    if (v.dur != null) row.durationMs = v.dur;
    if (v.w != null) row.width = v.w;
    if (v.h != null) row.height = v.h;
    if (v.gid) row.groupId = v.gid;
    let file: RandomAccessFile | null = null;
    let uri: string | null = null;
    if (v.data && this.d.createOutputFile) {
      const out = await this.d.createOutputFile(v.aid, MEDIA_AT_REST_EXT, cipherFileSize(v.size, v.cs, v.cc));
      file = out.file;
      uri = out.uri;
      row.localUri = uri;
    } else {
      // Gone for good (never downloaded on the old phone and the server copy is gone): shown as
      // "no longer available" instead of a download button that can never work.
      row.transferState = v.gone ? "unavailable" : "failed";
    }
    await this.d.attachmentStore.upsert(row);
    await this.log([{ kind: "att", id: v.aid, extra: uri ?? undefined }]);
    if (!file) {
      // Only the descriptor (and preview) came over: the media stays on the old phone.
      if (msg.dir === "incoming" && !v.gone) await this.d.messageStore.updateStatus(msg.id, "download_failed");
      this.att = null;
      return;
    }
    this.att = { skip: false, row, file, uri, received: new Set() };
  }

  private async applyChunk(index: number, ct: Uint8Array): Promise<void> {
    const a = this.att;
    if (!a || a.skip || !a.file) return;
    const { row } = a;
    if (index < 0 || index >= row.chunkCount || a.received.has(index)) throw new Error("unexpected media chunk");
    if (ct.length !== cipherChunkByteLength(row.plainSizeBytes, row.chunkSize, row.chunkCount, index)) throw new Error("bad media chunk length");
    // Authenticate with the attachment's own key before anything is written.
    const plain = decryptChunk({
      key: row.mediaKey,
      noncePrefix: row.noncePrefix,
      attachmentId: row.attachmentId,
      chunkIndex: index,
      chunkCount: row.chunkCount,
      plaintextSize: row.plainSizeBytes,
      ciphertext: ct,
    });
    plain.fill(0);
    await a.file.write(cipherChunkOffset(row.plainSizeBytes, row.chunkSize, row.chunkCount, index), ct);
    a.received.add(index);
    if (a.received.size === row.chunkCount) await this.closeAttachment();
  }

  /** Finish (all chunks) or abandon (interrupted) the attachment being written. */
  private async closeAttachment(): Promise<void> {
    const a = this.att;
    this.att = null;
    if (!a || a.skip || !a.file) return;
    await a.file.close().catch(() => undefined);
    const { row } = a;
    const done = a.received.size === row.chunkCount;
    const all = [...a.received].sort((x, y) => x - y);
    await this.d.attachmentStore.upsert({
      ...row,
      transferState: done ? "available" : "failed",
      atRestEncrypted: done ? true : undefined,
      localUri: done ? a.uri ?? undefined : undefined,
      downloadedChunks: all,
      updatedAt: this.d.now(),
    });
    if (done) {
      this.stats.media++;
      if (this.msg?.dir === "incoming" && this.msg.id === row.messageId) await this.d.messageStore.updateStatus(row.messageId, "available");
    } else if (a.uri) {
      await this.d.deleteFile?.(a.uri).catch(() => undefined);
    }
  }

  /** Round 3 backup: create the 1:1 chats the stream listed that had no message (contacts). */
  async ensureConversations(): Promise<void> {
    for (const id of this.convRecs.keys()) {
      const local = await this.conversationFor(id);
      if (local) this.touched.set(local, false);
    }
  }

  /** End of the stream (or of this run): close what is open and refresh previews and badges. */
  async finish(): Promise<void> {
    await this.closeAttachment();
    this.msg = null;
    await refreshChats(this.d, this.touched);
  }
}

/** Recompute the last-message preview and the unread badge of the chats an import touched. */
export async function refreshChats(
  d: Pick<HistoryImportDeps, "conversationStore" | "groupStore" | "messageStore" | "ownSyncStore">,
  touched: Map<string, boolean>,
  opts: { force?: boolean } = {},
): Promise<void> {
  for (const [id, isGroup] of touched) {
    const last = (await d.messageStore.listByConversation(id, 1)).at(-1) ?? null;
    const takesPreview = (prevAt: number) => opts.force || (last !== null && last.createdAt >= prevAt);
    const exact = d.ownSyncStore?.exactUnread ? await d.ownSyncStore.countUnread(id) : null;
    if (isGroup) {
      const g = await d.groupStore.getGroup(id);
      if (!g) continue;
      const next = { ...g };
      if (takesPreview(g.lastMessageAt)) {
        next.lastMessagePreview = last ? previewOf(last) : "";
        next.lastMessageAt = last?.createdAt ?? 0;
      }
      if (exact !== null) next.unreadCount = exact;
      await d.groupStore.upsertGroup(next);
    } else {
      const c = await d.conversationStore.getById(id);
      if (!c) continue;
      const next = { ...c };
      if (takesPreview(c.lastMessageAt)) {
        next.lastMessagePreview = last ? previewOf(last) : "";
        next.lastMessageAt = last?.createdAt ?? 0;
      }
      if (exact !== null) next.unreadCount = exact;
      await d.conversationStore.upsert(next);
    }
  }
}

/**
 * Undo an import (cancel / failed final check): removes exactly the rows it created — media files
 * and attachment rows, messages with their reactions / receipts / expiry, then chats and groups
 * it created that are empty again. Messages that were already on this phone stay.
 */
export async function rollbackImport(d: HistoryImportDeps, items: ImportItem[]): Promise<void> {
  const byKind = (k: ImportItemKind) => items.filter((i) => i.kind === k);
  const memberKey = (id: string) => {
    const i = id.indexOf("\n");
    return i < 0 ? null : { groupId: id.slice(0, i), userId: id.slice(i + 1) };
  };
  for (const it of byKind("member_auth")) {
    const k = memberKey(it.id);
    if (!k) continue;
    let prev: { a?: string; r?: string } = {};
    try {
      prev = JSON.parse(it.extra ?? "{}") as typeof prev;
    } catch {
      /* keep defaults */
    }
    const a = prev.a === "member" || prev.a === "quarantine" ? prev.a : "legacy";
    const r = prev.r === "pending" || prev.r === "reviewed" ? prev.r : "legacy";
    await d.groupStore.setMemberAuth?.(k.groupId, k.userId, a, r).catch(() => undefined);
  }
  for (const it of byKind("member_mik")) {
    const k = memberKey(it.id);
    if (k) await d.groupStore.setMemberMik?.(k.groupId, k.userId, { mismatch: false }).catch(() => undefined);
  }
  for (const it of byKind("member")) {
    const k = memberKey(it.id);
    if (k) await d.groupStore.deleteMember?.(k.groupId, k.userId).catch(() => undefined);
  }
  for (const a of byKind("att")) {
    await d.attachmentStore.delete(a.id).catch(() => undefined);
    if (a.extra) await d.deleteFile?.(a.extra).catch(() => undefined);
  }
  const touched = new Map<string, boolean>();
  for (const m of byKind("msg")) {
    const row = await d.messageStore.getById(m.id);
    if (!row) continue;
    let extra: { g: string | null; cid: string } = { g: null, cid: row.clientId };
    try {
      extra = { ...extra, ...(JSON.parse(m.extra ?? "{}") as object) };
    } catch {
      /* keep defaults */
    }
    await d.reactionStore.deleteForMessage(m.id).catch(() => undefined);
    await d.disappearingStore?.untrack(m.id).catch(() => undefined);
    if (extra.g) await d.groupReceiptStore?.deleteForMessage(extra.g, extra.cid).catch(() => undefined);
    await d.messageStore.delete(m.id);
    touched.set(row.conversationId, !!extra.g);
  }
  for (const g of byKind("group")) {
    if ((await d.messageStore.listByConversation(g.id, 1)).length > 0) continue;
    await d.groupStore.deleteGroup?.(g.id);
    await d.conversationStore.deleteIfEmpty?.(g.id);
    touched.delete(g.id);
  }
  for (const c of byKind("conv")) {
    if ((await d.messageStore.listByConversation(c.id, 1)).length > 0) continue;
    await d.conversationStore.deleteIfEmpty?.(c.id);
    touched.delete(c.id);
  }
  await refreshChats(d, touched, { force: true });
}
