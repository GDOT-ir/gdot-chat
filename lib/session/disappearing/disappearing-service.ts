/**
 * Phase 2 round 6 — disappearing messages, 1:1 and groups alike.
 *
 *  - Holds each conversation's timer (rev + device tie-break, D8 = A) and changes it: 1:1 by an
 *    E2EE `timer` message to the contact's devices and our other devices; groups through the
 *    group's sender-key channel, admins only (checked when sending and when receiving).
 *  - Stamps the timer into outgoing payloads; tracks when each message expires (outgoing: from
 *    sending; incoming: from first display, capped at 4 weeks).
 *  - Sweeps: deletes the message row, its reactions, attachment row + media files, outbox /
 *    retry / media blob cache entries, group receipts, then refreshes the chat preview; keeps a
 *    tombstone so a re-delivered envelope never brings the message back; checkpoints the WAL.
 *    A sweep runs on start / unlock and at the next expiry while the app is open.
 *  - Crash-safe: the expiry row is removed last, so an interrupted purge is simply redone.
 */
import { randomUUID } from "expo-crypto";

import type { IAttachmentStore } from "@/lib/db/attachment-store";
import type { IConversationStore } from "@/lib/db/conversation-store";
import { isQuietDbCancel } from "@/lib/db/db-errors";
import type { IGroupReceiptStore } from "@/lib/db/group-receipt-store";
import type { IGroupStore } from "@/lib/db/group-store";
import type { IMessageStore } from "@/lib/db/message-store";
import type { IOutboxStore } from "@/lib/db/outbox-store";
import type { IReactionStore } from "@/lib/db/reaction-store";
import { isMediaMessageKind, type Conversation, type LocalAttachment, type LocalMessage } from "@/lib/db/types";
import type { IMediaBlobCache } from "@/lib/media/media-blob-cache";
import { mediaPreviewLabel, serializeTimerPayload, withExpiry, type TimerPayload } from "@/lib/protocol/payload";

import type { ExpiryEntry, IDisappearingStore } from "./disappearing-store";
import { isSealedExpiringText } from "./ephemeral-bucket-cipher";
import type { ExpiryReaperManifest } from "./expiry-reaper-manifest";
import {
  incomingExpiresAt,
  isNewerTimer,
  outgoingExpiresAt,
  timerSystemLine,
  tombstoneKeys,
  TOMBSTONE_TTL_MS,
  type TimerState,
} from "./timer-policy";

export const DISAPPEARING_SWEEP_BATCH = 100;
/** Re-check at least this often while the app is open (timers drift across sleep). */
export const DISAPPEARING_MAX_TIMER_MS = 60_000;

export class GroupTimerNotAllowedError extends Error {
  constructor() {
    super("Only group admins can change disappearing messages.");
    this.name = "GroupTimerNotAllowedError";
  }
}

export type DisappearingDeps = {
  store: IDisappearingStore;
  messageStore: IMessageStore;
  reactionStore: IReactionStore;
  attachmentStore: IAttachmentStore;
  conversationStore: IConversationStore;
  groupStore?: IGroupStore | null;
  outboxStore?: IOutboxStore | null;
  mediaBlobCache?: IMediaBlobCache | null;
  pendingSends?: { remove(clientMessageIds: string[]): Promise<void> } | null;
  groupReceiptStore?: IGroupReceiptStore | null;
  /** Remove the attachment's files (at-rest .genc, source, playback registration). */
  deleteAttachmentFiles?: (row: LocalAttachment) => Promise<void>;
  /** e.g. PRAGMA wal_checkpoint(TRUNCATE) after a sweep. */
  checkpoint?: () => Promise<void>;
  /** P2-02: PII-free sidecar manifest for time-bucket key-shredding & background file reaping. */
  manifest?: ExpiryReaperManifest | null;
  /** P2-02: clear stale OS notifications when expired messages are purged. */
  cancelNotifications?: () => Promise<unknown>;
  /** P2-02: resolve durable .genc path for an attachment id so background reaper can delete it. */
  durableUriForAttachment?: (attachmentId: string) => string;
  localIdentity: () => Promise<{ userId: string; deviceId: string } | null>;
  sendDirect?: (conversation: Conversation, plaintext: string) => Promise<unknown>;
  sendGroup?: (groupId: string, plaintext: string) => Promise<unknown>;
  /** Display name for system lines ("Alice set …"). */
  displayName?: (userId: string) => Promise<string | null>;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
};

export type DisappearingTarget = { conversationId: string; isGroup: boolean };

export class DisappearingService {
  private readonly now: () => number;
  private handle: unknown = null;
  private sweeping: Promise<number> | null = null;
  private listeners = new Set<(conversationIds: string[]) => void>();
  private stopped = false;

  constructor(private readonly d: DisappearingDeps) {
    this.now = d.now ?? (() => Date.now());
  }

  onChange(listener: (conversationIds: string[]) => void): () => void {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  }

  private emit(ids: string[]): void {
    for (const l of this.listeners) {
      try {
        l(ids);
      } catch {
        /* UI listener errors never break the sweep */
      }
    }
  }

  async getTimer(conversationId: string): Promise<TimerState | null> {
    return this.d.store.getTimer(conversationId);
  }

  async ttlFor(conversationId: string): Promise<number> {
    try {
      return (await this.d.store.getTimer(conversationId))?.ttlSec ?? 0;
    } catch (e) {
      if (isQuietDbCancel(e)) return 0;
      throw e;
    }
  }

  /** Stamp the conversation's current timer into an outgoing plaintext. */
  async stamp(conversationId: string, plaintext: string): Promise<{ plaintext: string; ttlSec: number }> {
    const ttlSec = await this.ttlFor(conversationId);
    return { plaintext: withExpiry(plaintext, ttlSec), ttlSec };
  }

  /** Stamp an explicit timer (a resend keeps the timer the message was first sent with). */
  async ttlOfMessage(messageId: string): Promise<number> {
    return (await this.d.store.get(messageId))?.ttlSec ?? 0;
  }

  async trackOutgoing(m: { id: string; conversationId: string; isGroup: boolean }, ttlSec: number, sentAtMs: number): Promise<void> {
    if (ttlSec <= 0) return;
    const expiresAtMs = outgoingExpiresAt(sentAtMs, ttlSec);
    await this.d.store.track({
      messageId: m.id,
      conversationId: m.conversationId,
      isGroup: m.isGroup,
      direction: "outgoing",
      ttlSec,
      expiresAtMs,
    });
    await this.sealMessageAndFiles(m.id, expiresAtMs);
    this.schedule();
  }

  /** An incoming message stated a timer: only the unread cap runs until it is displayed. */
  async trackIncoming(m: { id: string; conversationId: string; isGroup: boolean }, ttlSec: number, receivedAtMs: number): Promise<void> {
    if (ttlSec <= 0) return;
    const expiresAtMs = incomingExpiresAt(receivedAtMs, ttlSec);
    await this.d.store.track({
      messageId: m.id,
      conversationId: m.conversationId,
      isGroup: m.isGroup,
      direction: "incoming",
      ttlSec,
      expiresAtMs,
    });
    await this.sealMessageAndFiles(m.id, expiresAtMs);
    await this.adoptFromStamp(m.conversationId, ttlSec);
    this.schedule();
  }

  /** P2-02: seal a disappearing message plaintext under its time-bucket key and register any attachment files. */
  private async sealMessageAndFiles(messageId: string, expiresAtMs: number): Promise<void> {
    const manifest = this.d.manifest;
    if (!manifest) return;
    try {
      const msg = await this.d.messageStore.getById(messageId);
      if (msg && msg.plaintext && !isSealedExpiringText(msg.plaintext) && this.d.messageStore.updatePlaintext) {
        const sealed = await manifest.sealMessage(messageId, msg.plaintext, expiresAtMs);
        await this.d.messageStore.updatePlaintext(messageId, sealed);
      }
      const attachments: LocalAttachment[] = [];
      const byMsg = await this.d.attachmentStore.getByMessageId(messageId);
      if (byMsg) attachments.push(byMsg);
      if (msg?.attachmentId && msg.attachmentId !== byMsg?.attachmentId) {
        const byId = await this.d.attachmentStore.get(msg.attachmentId);
        if (byId) attachments.push(byId);
      }
      for (const a of attachments) {
        await this.registerAttachmentPaths(a, expiresAtMs);
      }
    } catch (e) {
      if (!isQuietDbCancel(e)) throw e;
    }
  }

  private async registerAttachmentPaths(a: Pick<LocalAttachment, "attachmentId" | "localUri" | "sourceUri">, expiresAtMs: number): Promise<void> {
    const manifest = this.d.manifest;
    if (!manifest) return;
    const uris = new Set<string>();
    if (a.localUri) uris.add(a.localUri);
    if (a.sourceUri) uris.add(a.sourceUri);
    if (this.d.durableUriForAttachment) uris.add(this.d.durableUriForAttachment(a.attachmentId));
    for (const uri of uris) {
      await manifest.registerFile(uri, expiresAtMs);
    }
  }

  /** P2-02: register a newly written .genc or share-temp file if its message is disappearing. */
  async registerExpiringFile(filePath: string, ref: { messageId?: string; attachmentId?: string }): Promise<void> {
    const manifest = this.d.manifest;
    if (!manifest || !filePath) return;
    let messageId = ref.messageId;
    if (!messageId && ref.attachmentId) {
      const att = await this.d.attachmentStore.get(ref.attachmentId).catch(() => null);
      messageId = att?.messageId;
    }
    if (!messageId) return;
    const exp = await this.d.store.get(messageId).catch(() => null);
    if (!exp) return;
    await manifest.registerFile(filePath, exp.expiresAtMs);
  }

  /** P2-02: seal a conversation/group preview if its message is disappearing. */
  async sealPreviewIfExpiring(conversationId: string, preview: string, messageId?: string): Promise<string> {
    const manifest = this.d.manifest;
    if (!manifest || !preview || !messageId || isSealedExpiringText(preview)) return preview;
    const exp = await this.d.store.get(messageId).catch(() => null);
    if (!exp) return preview;
    return manifest.sealPreview(conversationId, preview, exp.expiresAtMs);
  }

  /**
   * A message stated a timer for a conversation where we know none (a late joiner, a timer
   * message that never arrived): show that timer. rev 0 so any real timer message wins.
   */
  private async adoptFromStamp(conversationId: string, ttlSec: number): Promise<void> {
    const cur = await this.d.store.getTimer(conversationId);
    if (cur) return;
    await this.d.store.setTimer(conversationId, { ttlSec, rev: 0, dev: "", updatedAt: this.now() });
    this.emit([conversationId]);
  }

  /** Was this message already removed (a re-delivery of an envelope that disappeared)? */
  async isGone(m: { serverEnvelopeId?: string | null; clientId?: string | null }): Promise<boolean> {
    const keys = tombstoneKeys(m);
    if (keys.length === 0) return false;
    return this.d.store.hasTombstone(keys, this.now());
  }

  async isGroupAdmin(groupId: string, userId: string): Promise<boolean> {
    const g = this.d.groupStore;
    if (!g) return false;
    const group = await g.getGroup(groupId);
    if (!group) return false;
    if (group.createdByUserId === userId) return true;
    const local = await this.d.localIdentity();
    if (local?.userId === userId && group.myRole === "admin") return true;
    const members = await g.listMembers(groupId, true);
    return members.some((m) => m.userId === userId && m.role === "admin");
  }

  /** 1:1: either side may change it. Groups: admins only. */
  async canChangeTimer(conversationId: string, isGroup: boolean): Promise<boolean> {
    if (!isGroup) return true;
    const local = await this.d.localIdentity();
    return !!local && (await this.isGroupAdmin(conversationId, local.userId));
  }

  /** Change a 1:1 chat's timer (0 = off) and tell the contact's devices and our other devices. */
  async setConversationTimer(conversationId: string, ttlSec: number): Promise<TimerState> {
    const conversation = await this.d.conversationStore.getById(conversationId);
    if (!conversation) throw new Error("Conversation not found");
    const state = await this.nextLocalState(conversationId, ttlSec);
    await this.d.store.setTimer(conversationId, state);
    await this.insertSystemLine(conversationId, ttlSec, null);
    this.emit([conversationId]);
    await this.d.sendDirect?.(
      conversation,
      serializeTimerPayload({ ttlSec, rev: state.rev, dev: state.dev, peerUserId: conversation.peerUserId }),
    );
    return state;
  }

  /** Change a group's timer (admins only) and send it through the group's sender-key channel. */
  async setGroupTimer(groupId: string, ttlSec: number): Promise<TimerState> {
    const local = await this.d.localIdentity();
    if (!local || !(await this.isGroupAdmin(groupId, local.userId))) throw new GroupTimerNotAllowedError();
    const state = await this.nextLocalState(groupId, ttlSec);
    await this.d.store.setTimer(groupId, state);
    await this.insertSystemLine(groupId, ttlSec, null);
    this.emit([groupId]);
    await this.d.sendGroup?.(groupId, serializeTimerPayload({ ttlSec, rev: state.rev, dev: state.dev, groupId }));
    return state;
  }

  /** Re-send a group's current timer (e.g. after adding a member). Admins only; no-op if none. */
  async rebroadcastGroupTimer(groupId: string): Promise<boolean> {
    const local = await this.d.localIdentity();
    if (!local || !(await this.isGroupAdmin(groupId, local.userId))) return false;
    const cur = await this.d.store.getTimer(groupId);
    if (!cur || cur.rev < 1) return false;
    await this.d.sendGroup?.(groupId, serializeTimerPayload({ ttlSec: cur.ttlSec, rev: cur.rev, dev: cur.dev, groupId }));
    return true;
  }

  private async nextLocalState(conversationId: string, ttlSec: number): Promise<TimerState> {
    if (!Number.isSafeInteger(ttlSec) || ttlSec < 0) throw new Error("Invalid timer");
    const local = await this.d.localIdentity();
    const cur = await this.d.store.getTimer(conversationId);
    return { ttlSec, rev: (cur?.rev ?? 0) + 1, dev: local?.deviceId ?? "local", updatedAt: this.now() };
  }

  /**
   * A timer message arrived. `target` is the conversation it is for (already authenticated by
   * the caller: the 1:1 contact, our own device, or a group member). Group: sender must be an
   * admin. Returns whether it was applied.
   */
  async applyIncomingTimer(
    payload: TimerPayload,
    target: DisappearingTarget,
    sender: { userId: string; deviceId: string },
  ): Promise<boolean> {
    if (target.isGroup && !(await this.isGroupAdmin(target.conversationId, sender.userId))) return false;
    const cur = await this.d.store.getTimer(target.conversationId);
    if (!isNewerTimer(payload, cur)) return false;
    await this.d.store.setTimer(target.conversationId, { ttlSec: payload.ttlSec, rev: payload.rev, dev: payload.dev, updatedAt: this.now() });
    if (!cur || cur.ttlSec !== payload.ttlSec) {
      const local = await this.d.localIdentity();
      await this.insertSystemLine(target.conversationId, payload.ttlSec, local?.userId === sender.userId ? null : sender);
    }
    this.emit([target.conversationId]);
    return true;
  }

  private async insertSystemLine(conversationId: string, ttlSec: number, actor: { userId: string; deviceId: string } | null): Promise<void> {
    let who = "You";
    if (actor) who = (await this.d.displayName?.(actor.userId).catch(() => null)) || "Your contact";
    const local = await this.d.localIdentity();
    const msg: LocalMessage = {
      id: randomUUID(),
      clientId: randomUUID(),
      conversationId,
      direction: actor ? "incoming" : "outgoing",
      kind: "system",
      plaintext: timerSystemLine(who, ttlSec),
      status: "delivered",
      senderDeviceId: actor?.deviceId ?? local?.deviceId ?? "local-device",
      senderUserId: actor?.userId ?? local?.userId,
      createdAt: this.now(),
    };
    await this.d.messageStore.insert(msg);
  }

  /**
   * The user saw these incoming messages: their clocks start now — or, for a read notice from
   * another own device (Phase 3 round 1), at the real read time `atMs` (never in the future).
   */
  async markDisplayed(messageIds: string[], atMs?: number): Promise<number> {
    if (messageIds.length === 0) return 0;
    const now = this.now();
    const at = atMs == null ? now : Math.min(atMs, now);
    const changed = await this.d.store.markDisplayed(messageIds, at, async (id) => {
      const m = await this.d.messageStore.getById(id);
      return m?.createdAt ?? null;
    });
    if (changed.length > 0) {
      const refreshedConvs = new Map<string, boolean>();
      for (const e of changed) {
        if (e.expiresAtMs > now) {
          await this.sealMessageAndFiles(e.messageId, e.expiresAtMs);
          refreshedConvs.set(e.conversationId, e.isGroup);
        }
      }
      if (this.d.manifest) {
        for (const [cid, isGroup] of refreshedConvs) {
          await this.refreshPreview(cid, isGroup, true).catch(() => undefined);
        }
      }
      if (changed.some((e) => e.expiresAtMs <= now)) {
        await this.sweep();
      } else {
        this.schedule();
      }
    }
    return changed.length;
  }

  /** Remove everything that is due. Serialised; returns how many messages were removed. */
  sweep(): Promise<number> {
    if (this.sweeping) return this.sweeping;
    const run = this.sweepInner().finally(() => {
      this.sweeping = null;
    });
    this.sweeping = run;
    return run;
  }

  private async sweepInner(): Promise<number> {
    let removed = 0;
    const touched = new Map<string, boolean>();
    try {
      const now = this.now();
      await this.d.store.pruneTombstones(now);
      for (;;) {
        const due = await this.d.store.listDue(now, DISAPPEARING_SWEEP_BATCH);
        if (due.length === 0) break;
        for (const e of due) {
          await this.purgeOne(e, now);
          touched.set(e.conversationId, e.isGroup);
          removed++;
        }
        if (due.length < DISAPPEARING_SWEEP_BATCH) break;
      }
      for (const [id, isGroup] of touched) await this.refreshPreview(id, isGroup);
      const reaped = await this.d.manifest?.reap(now).catch(() => null);
      if (removed > 0) await this.d.checkpoint?.().catch(() => undefined);
      if (removed > 0 || reaped?.clearedNotifications) {
        await this.d.cancelNotifications?.().catch(() => undefined);
      }
    } catch (e) {
      // Locked mid-sweep: the rest is redone at the next unlock (expiry rows are removed last).
      if (!isQuietDbCancel(e)) throw e;
    } finally {
      if (touched.size > 0) this.emit([...touched.keys()]);
      this.schedule();
    }
    return removed;
  }

  private async purgeOne(e: ExpiryEntry, now: number): Promise<void> {
    const msg = await this.d.messageStore.getById(e.messageId);
    if (msg) await this.d.store.addTombstones(tombstoneKeys(msg), now + TOMBSTONE_TTL_MS);
    const attachments: LocalAttachment[] = [];
    const byMessage = await this.d.attachmentStore.getByMessageId(e.messageId);
    if (byMessage) attachments.push(byMessage);
    if (msg?.attachmentId && msg.attachmentId !== byMessage?.attachmentId) {
      const byId = await this.d.attachmentStore.get(msg.attachmentId);
      if (byId) attachments.push(byId);
    }
    for (const a of attachments) {
      try {
        await this.d.deleteAttachmentFiles?.(a);
      } catch {
        /* a missing file is fine; the row still goes */
      }
      if (this.d.manifest) {
        if (a.localUri) await this.d.manifest.unregisterFile(a.localUri).catch(() => undefined);
        if (a.sourceUri) await this.d.manifest.unregisterFile(a.sourceUri).catch(() => undefined);
        if (this.d.durableUriForAttachment) {
          await this.d.manifest.unregisterFile(this.d.durableUriForAttachment(a.attachmentId)).catch(() => undefined);
        }
      }
      await this.d.attachmentStore.delete(a.attachmentId);
    }
    await this.d.reactionStore.deleteForMessage(e.messageId);
    if (msg) {
      await this.d.outboxStore?.delete(msg.clientId);
      await this.d.mediaBlobCache?.delete(msg.clientId);
      await this.d.pendingSends?.remove([msg.clientId]);
      if (e.isGroup) await this.d.groupReceiptStore?.deleteForMessage(e.conversationId, msg.clientId);
      await this.d.messageStore.delete(e.messageId);
    }
    await this.d.store.untrack(e.messageId);
  }

  private async refreshPreview(conversationId: string, isGroup: boolean, forceReseal = false): Promise<void> {
    const last = (await this.d.messageStore.listByConversation(conversationId, 20)).filter((m) => m.kind !== "system").pop();
    const plainPreview = !last ? "" : isMediaMessageKind(last.kind) ? mediaPreviewLabel(last.kind) : last.plaintext.slice(0, 120);
    const storedPreview = last && plainPreview ? await this.sealPreviewIfExpiring(conversationId, plainPreview, last.id) : plainPreview;
    if (isGroup) {
      const g = await this.d.groupStore?.getGroup(conversationId);
      if (g && (forceReseal || g.lastMessagePreview !== plainPreview)) {
        await this.d.groupStore?.touchPreview(conversationId, storedPreview, last?.createdAt ?? g.lastMessageAt);
      }
      return;
    }
    const c = await this.d.conversationStore.getById(conversationId);
    if (c && (forceReseal || c.lastMessagePreview !== plainPreview)) {
      await this.d.conversationStore.upsert({ ...c, lastMessagePreview: storedPreview, lastMessageAt: last?.createdAt ?? c.lastMessageAt });
    }
  }

  /** Arm the in-app timer for the next expiry (foreground only; sweeps on start are the guarantee). */
  schedule(): void {
    if (this.stopped) return;
    void (async () => {
      let next: number | null;
      try {
        next = await this.d.store.nextExpiry();
      } catch {
        return;
      }
      this.clear();
      if (next == null || this.stopped) return;
      const delay = Math.min(Math.max(0, next - this.now()), DISAPPEARING_MAX_TIMER_MS);
      const set = this.d.setTimer ?? ((fn: () => void, ms: number) => setTimeout(fn, ms));
      this.handle = set(() => {
        this.handle = null;
        void this.sweep().catch(() => undefined);
      }, delay);
    })();
  }

  private clear(): void {
    if (this.handle == null) return;
    const clear = this.d.clearTimer ?? ((h: unknown) => clearTimeout(h as ReturnType<typeof setTimeout>));
    clear(this.handle);
    this.handle = null;
  }

  /** App start / unlock: reload sidecar manifest (picking up native shreds), sweep now, and arm timer. */
  async start(): Promise<number> {
    this.stopped = false;
    await this.d.manifest?.reload().catch(() => undefined);
    return this.sweep();
  }

  /** Best-effort bounded sweep immediately before DB close on lock (never hangs lock). */
  async sweepBeforeLock(timeoutMs = 450): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | null = null;
    try {
      await Promise.race([
        this.sweep().catch(() => 0),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, timeoutMs);
        }),
      ]);
    } finally {
      if (timer != null) clearTimeout(timer);
      this.stop();
    }
  }

  /** Lock / sign-out: no timer while the DB is closed. */
  stop(): void {
    this.stopped = true;
    this.clear();
  }
}
