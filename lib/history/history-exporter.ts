/**
 * Phase 3 round 1b — reads this phone's chats (through the store interfaces, so the same code runs
 * on SQLCipher and in the in-memory test phones) and yields archive records in a fixed order:
 * 1:1 chats, then groups, each oldest message first. After each message (with its media) a
 * cursor is yielded; a resumed transfer starts after the last cursor the other phone confirmed.
 *
 * Copied: messages (texts, media descriptors, system lines), reactions, own read state, group
 * receipts, running disappearing timers (absolute expiry kept), timer settings, group rows and
 * members. NOT copied: sessions, keys, sender keys, tombstones, quarantine, drafts, settings, and
 * disappearing messages that already expired.
 */
import type { IAttachmentStore } from "@/lib/db/attachment-store";
import { isGroupAnchor } from "@/lib/db/conversation-store";
import type { IConversationStore } from "@/lib/db/conversation-store";
import type { IGroupReceiptStore } from "@/lib/db/group-receipt-store";
import type { IGroupStore } from "@/lib/db/group-store";
import type { IMessageStore } from "@/lib/db/message-store";
import type { IOwnSyncStore } from "@/lib/db/own-sync-store";
import type { IReactionStore } from "@/lib/db/reaction-store";
import type { LocalAttachment, LocalMessage } from "@/lib/db/types";
import { bytesToBase64 } from "@/lib/crypto/encoding";
import { cipherChunkByteLength, cipherChunkOffset, cipherFileSize, MEDIA_AT_REST_MAGIC } from "@/lib/media/media-at-rest";
import type { RandomAccessFile } from "@/lib/media/random-access-file";
import type { IDisappearingStore } from "@/lib/session/disappearing/disappearing-store";

import type { ArchiveRecord, AttRec, MsgRec } from "./history-archive";
import { HIST_RECENT_MEDIA_MS, type MediaMode } from "./history-protocol";

export type ExportCursor = { conv: string; at: number; id: string };

export type HistoryExportDeps = {
  conversationStore: Pick<IConversationStore, "listAll">;
  groupStore: Pick<IGroupStore, "listGroups" | "listMembers">;
  messageStore: Pick<IMessageStore, "listByConversation">;
  reactionStore: Pick<IReactionStore, "listForMessage">;
  attachmentStore: Pick<IAttachmentStore, "getByMessageId" | "get">;
  groupReceiptStore?: Pick<IGroupReceiptStore, "listForMessage"> | null;
  ownSyncStore?: Pick<IOwnSyncStore, "isRead"> | null;
  disappearingStore?: Pick<IDisappearingStore, "get" | "getTimer"> | null;
  /** Opens a durable at-rest media file (.genc) for reading. */
  openFile?: ((uri: string) => Promise<RandomAccessFile>) | null;
  /**
   * Follow-up: media this phone never downloaded. Tries the normal download (this phone's own
   * access to the relay); "gone" when the server copy no longer exists; "failed" on a network
   * error or timeout (the transfer goes on, the descriptor is sent as before).
   */
  fetchMissingMedia?: ((att: LocalAttachment) => Promise<MissingMediaResult>) | null;
};

export type MissingMediaResult = "available" | "gone" | "failed";

export type ExportItem = { record: ArchiveRecord } | { cursor: ExportCursor } | { estimate: number };

export type ExportOptions = {
  mediaMode: MediaMode;
  now: number;
  cursor?: ExportCursor | null;
  /** Do not read media bytes; yield { estimate } with their size instead (disk-space estimate). */
  dryRun?: boolean;
  /**
   * Phase 3 round 3 (encrypted backup file) — extension points; the 1b transfer leaves them unset.
   *  - skipDisappearing: never write a message that has a disappearing timer running (nor its
   *    media, reactions, receipts or read state), nor one sent while the chat's timer is on.
   *  - includeEmptyChats: also write 1:1 chats without messages (the contact list).
   *  - memberDetails: also write each group member's signed-membership / quarantine state.
   */
  backup?: { skipDisappearing?: boolean; includeEmptyChats?: boolean; memberDetails?: boolean };
};

const PAGE = 500;

/** All messages of one conversation, oldest first by (createdAt, id). */
export async function allMessages(store: Pick<IMessageStore, "listByConversation">, conversationId: string): Promise<LocalMessage[]> {
  const byId = new Map<string, LocalMessage>();
  let before: number | undefined;
  for (;;) {
    const page = await store.listByConversation(conversationId, PAGE, before);
    let fresh = 0;
    let oldest = Number.POSITIVE_INFINITY;
    for (const m of page) {
      if (!byId.has(m.id)) {
        byId.set(m.id, m);
        fresh++;
      }
      oldest = Math.min(oldest, m.createdAt);
    }
    if (page.length < PAGE || fresh === 0) break;
    // Inclusive of the oldest timestamp (+1, exclusive cursor) so equal timestamps are never skipped.
    before = oldest + 1;
  }
  return [...byId.values()].sort((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

function afterCursor(c: ExportCursor | null | undefined, key: string, m: LocalMessage): boolean {
  if (!c || c.conv !== key) return true;
  if (m.createdAt !== c.at) return m.createdAt > c.at;
  return m.id > c.id;
}

const u32 = (b: Uint8Array, o = 0) => new DataView(b.buffer, b.byteOffset, b.byteLength).getUint32(o);

/**
 * How to read cipher chunk i of an at-rest file: sent media is "packed" (count + length-prefixed
 * chunks), downloaded media "fixed-slot". Legacy whole-file wraps and incomplete files: null.
 */
export async function atRestChunkReader(file: RandomAccessFile, row: LocalAttachment): Promise<((i: number) => Promise<Uint8Array>) | null> {
  const { plainSizeBytes: size, chunkSize: cs, chunkCount: cc } = row;
  if (file.size < 8 || cc <= 0) return null;
  const head = await file.read(0, 8);
  if (new TextDecoder().decode(head) === MEDIA_AT_REST_MAGIC) return null;
  if (u32(head) === cc) {
    const offsets: number[] = [];
    let o = 4;
    let ok = true;
    for (let i = 0; i < cc; i++) {
      if (o + 4 > file.size) {
        ok = false;
        break;
      }
      const len = u32(await file.read(o, 4));
      if (len !== cipherChunkByteLength(size, cs, cc, i)) {
        ok = false;
        break;
      }
      offsets.push(o + 4);
      o += 4 + len;
    }
    if (ok && o === file.size) return (i) => file.read(offsets[i]!, cipherChunkByteLength(size, cs, cc, i));
  }
  if (file.size === cipherFileSize(size, cs, cc)) {
    return (i) => file.read(cipherChunkOffset(size, cs, cc, i), cipherChunkByteLength(size, cs, cc, i));
  }
  return null;
}

function attRecord(a: LocalAttachment, data: boolean, gone = false): AttRec {
  const r: AttRec = {
    aid: a.attachmentId,
    kind: a.kind,
    mime: a.mimeType,
    size: a.plainSizeBytes,
    cs: a.chunkSize,
    cc: a.chunkCount,
    key: bytesToBase64(a.mediaKey),
    np: bytesToBase64(a.noncePrefix),
    data,
    at: a.createdAt,
  };
  if (gone && !data) r.gone = true;
  if (a.fileName) r.name = a.fileName;
  if (a.thumbnail && a.thumbnail.length > 0) r.thumb = bytesToBase64(a.thumbnail);
  if (a.metadataUnchecked) r.unchecked = true;
  if (a.durationMs != null) r.dur = a.durationMs;
  if (a.width != null) r.w = a.width;
  if (a.height != null) r.h = a.height;
  if (a.groupId) r.gid = a.groupId;
  return r;
}

function wantsMediaData(mode: MediaMode, m: LocalMessage, now: number): boolean {
  if (mode === "previews") return false;
  if (mode === "recent") return m.createdAt >= now - HIST_RECENT_MEDIA_MS;
  return true;
}

export async function* exportHistory(d: HistoryExportDeps, o: ExportOptions): AsyncGenerator<ExportItem> {
  const groups = await d.groupStore.listGroups();
  const groupIds = new Set(groups.map((g) => g.id));
  const convs = (await d.conversationStore.listAll()).filter((c) => !isGroupAnchor(c) && !groupIds.has(c.id));
  type Entry = { key: string; id: string; isGroup: boolean };
  const order: Entry[] = [
    ...convs.map((c) => ({ key: "1:" + c.id, id: c.id, isGroup: false })),
    ...groups.map((g) => ({ key: "2:" + g.id, id: g.id, isGroup: true })),
  ].sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  const convById = new Map(convs.map((c) => [c.id, c]));
  const groupById = new Map(groups.map((g) => [g.id, g]));

  for (const e of order) {
    if (o.cursor && e.key < o.cursor.conv) continue;
    const messages = (await allMessages(d.messageStore, e.id)).filter((m) => afterCursor(o.cursor, e.key, m));
    const keepEmpty = !!o.backup?.includeEmptyChats && !e.isGroup && !o.cursor;
    if (messages.length === 0 && !keepEmpty) continue;
    const timer = (await d.disappearingStore?.getTimer(e.id)) ?? undefined;
    if (e.isGroup) {
      const g = groupById.get(e.id)!;
      const details = !!o.backup?.memberDetails;
      const members = (await d.groupStore.listMembers(e.id, false)).map((m) => ({
        userId: m.userId,
        username: m.username,
        role: m.role,
        joinedAt: m.joinedAt,
        leftAt: m.leftAt,
        ...(m.usernameSource && m.usernameSource !== "placeholder" ? { unSrc: m.usernameSource } : {}),
        ...(m.usernameUpdatedAt != null ? { unAt: m.usernameUpdatedAt } : {}),
        ...(m.serverDomain ? { sd: m.serverDomain } : {}),
        ...(details
          ? {
              auth: m.authState ?? "legacy",
              rv: m.reviewState ?? "legacy",
              je: m.joinedEpoch ?? null,
              le: m.leftEpoch ?? null,
              pin: m.pinnedMik ? bytesToBase64(m.pinnedMik) : null,
              acc: m.acceptedMik ? bytesToBase64(m.acceptedMik) : null,
              mm: !!m.mikMismatch,
            }
          : {}),
      }));
      yield { record: { k: "group", v: { id: g.id, meta: null, ...(g.title ? { title: g.title } : {}), ...(g.titleUpdatedAt != null ? { titleAt: g.titleUpdatedAt } : {}), ...(g.titleActorUserId ? { titleBy: g.titleActorUserId } : {}), by: g.createdByUserId, at: g.createdAt, role: g.myRole, members, ...(timer ? { timer } : {}) } } };
    } else {
      const c = convById.get(e.id)!;
      yield { record: { k: "conv", v: { id: c.id, peer: c.peerUserId, name: c.peerUsername, pdev: c.peerDeviceId, ...(timer ? { timer } : {}) } } };
    }

    for (const m of messages) {
      const exp = (await d.disappearingStore?.get(m.id)) ?? null;
      if (exp && exp.expiresAtMs <= o.now) continue; // already gone (or about to be): never copied
      if (o.backup?.skipDisappearing) {
        // Round 3 (D3): disappearing content never goes into a backup file.
        if (exp) continue;
        if (timer && timer.ttlSec > 0 && m.kind !== "system" && m.createdAt >= timer.updatedAt) continue;
      }
      const rec: MsgRec = {
        conv: e.id,
        g: e.isGroup,
        cid: m.clientId,
        dir: m.direction,
        kind: m.kind,
        text: m.plaintext,
        st: m.status,
        sdev: m.senderDeviceId,
        at: m.createdAt,
      };
      if (m.senderUserId) rec.suser = m.senderUserId;
      if (m.serverEnvelopeId) rec.env = m.serverEnvelopeId;
      if (m.messageType) rec.mt = m.messageType;
      if (m.attachmentId) rec.aid = m.attachmentId;
      if (m.direction === "incoming" && d.ownSyncStore && (await d.ownSyncStore.isRead(m.id))) rec.read = true;
      if (exp) rec.exp = { ttl: exp.ttlSec, at: exp.expiresAtMs, ...(exp.displayedAtMs != null ? { shown: exp.displayedAtMs } : {}) };
      const rx = await d.reactionStore.listForMessage(m.id);
      if (rx && rx.length > 0) rec.rx = rx.map((r) => ({ e: r.emoji, u: [...r.users] }));
      if (e.isGroup && m.direction === "outgoing" && d.groupReceiptStore) {
        const gr = await d.groupReceiptStore.listForMessage(e.id, m.clientId);
        if (gr.length > 0) rec.gr = gr.map((r) => ({ u: r.fromUserId, d: r.fromDeviceId, k: r.kind, at: r.at }));
      }
      yield { record: { k: "msg", v: rec } };

      let att = m.attachmentId ? ((await d.attachmentStore.get(m.attachmentId)) ?? (await d.attachmentStore.getByMessageId(m.id))) : await d.attachmentStore.getByMessageId(m.id);
      if (att) {
        let reader: ((i: number) => Promise<Uint8Array>) | null = null;
        let file: RandomAccessFile | null = null;
        let gone = false;
        const wanted = wantsMediaData(o.mediaMode, m, o.now);
        const haveLocally = (a: LocalAttachment) => a.transferState === "available" && !!a.localUri && !!a.atRestEncrypted;
        // Media this phone never downloaded: fetch it from the relay first (never in previews-only,
        // never for media the mode leaves out, never for the size estimate).
        // SEC-109: only INCOMING media may be fetched from the relay here. The fetch uses this
        // phone's authenticated (Bearer JWT) download path; doing that for an OUTGOING attachment
        // that was uploaded anonymously (sealed sender) would link this account to that upload.
        const mayFetch = m.direction === "incoming";
        if (mayFetch && wanted && !haveLocally(att) && d.fetchMissingMedia && !o.dryRun && att.transferState !== "uploading") {
          let res: MissingMediaResult = "failed";
          try {
            res = await d.fetchMissingMedia(att);
          } catch {
            res = "failed";
          }
          if (res === "gone") gone = true;
          att = (await d.attachmentStore.get(att.attachmentId)) ?? att;
        }
        const usable = wanted && haveLocally(att) && !!d.openFile;
        if (mayFetch && o.dryRun && wanted && !haveLocally(att) && !!d.fetchMissingMedia && att.transferState !== "uploading") {
          // It may be downloaded during the transfer: count it for the size estimate.
          yield { record: { k: "att", v: attRecord(att, false) } };
          yield { estimate: cipherFileSize(att.plainSizeBytes, att.chunkSize, att.chunkCount) };
        } else if (usable && o.dryRun) {
          yield { record: { k: "att", v: attRecord(att, true) } };
          yield { estimate: cipherFileSize(att.plainSizeBytes, att.chunkSize, att.chunkCount) };
        } else {
          if (usable) {
            try {
              file = await d.openFile!(att.localUri!);
              reader = await atRestChunkReader(file, att);
            } catch {
              reader = null;
            }
          }
          yield { record: { k: "att", v: attRecord(att, !!reader, gone) } };
          try {
            if (reader) {
              for (let i = 0; i < att.chunkCount; i++) yield { record: { k: "attdata", index: i, bytes: await reader(i) } };
            }
          } finally {
            await file?.close().catch(() => undefined);
          }
        }
      }
      yield { cursor: { conv: e.key, at: m.createdAt, id: m.id } };
    }
  }
}

/** Rough number of bytes the other phone will store (texts + selected media). */
export async function estimateHistoryBytes(d: HistoryExportDeps, mediaMode: MediaMode, now: number): Promise<{ bytes: number; messages: number }> {
  let bytes = 0;
  let messages = 0;
  for await (const it of exportHistory(d, { mediaMode, now, dryRun: true })) {
    if ("estimate" in it) bytes += it.estimate;
    else if ("record" in it && it.record.k === "msg") {
      messages++;
      bytes += 256 + it.record.v.text.length * 2;
    }
  }
  return { bytes, messages };
}
