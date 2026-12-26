/**
 * Phase 3 round 1b — exporter + importer over in-memory phones (the same store interfaces as
 * SQLCipher): what is copied, what is not, 1:1 / group parity, disappearing messages, media modes
 * and formats, idempotent re-imports with merging, resume by cursor and cancel rollback.
 * Every test builds its own two phones and data.
 */
import { randomUUID } from "node:crypto";

import { describe, expect, it } from "vitest";

import { encryptChunk, generateMediaKey, generateNoncePrefix } from "@/lib/crypto/media-aead";
import { MemoryGroupReceiptStore } from "@/lib/db/group-receipt-store";
import { MemoryGroupStore } from "@/lib/db/group-store";
import { MemoryOwnSyncStore } from "@/lib/db/own-sync-store";
import type { LocalAttachment, LocalMessage } from "@/lib/db/types";
import { ArchiveReader, ArchiveWriter } from "@/lib/history/history-archive";
import { exportHistory, estimateHistoryBytes, type ExportCursor, type HistoryExportDeps } from "@/lib/history/history-exporter";
import { HistoryImporter, rollbackImport, type HistoryImportDeps, type ImportItem } from "@/lib/history/history-importer";
import type { MediaMode } from "@/lib/history/history-protocol";
import { packCipherChunks } from "@/lib/media/media-pack";
import { MemoryRandomAccessFile } from "@/lib/media/random-access-file";
import { MemoryDisappearingStore } from "@/lib/session/disappearing/disappearing-store";
import { tombstoneKeys } from "@/lib/session/disappearing/timer-policy";
import { MemoryAttachmentStore, MemoryConversationStore, MemoryMessageStore, MemoryReactionStore } from "@/lib/test/memory-stores";

const DAY = 86_400_000;

function memPhone(label: string) {
  const messageStore = new MemoryMessageStore();
  const files = new Map<string, Uint8Array>();
  const s = {
    label,
    messageStore,
    conversationStore: new MemoryConversationStore(),
    groupStore: new MemoryGroupStore(),
    reactionStore: new MemoryReactionStore(),
    attachmentStore: new MemoryAttachmentStore(),
    groupReceiptStore: new MemoryGroupReceiptStore(),
    ownSyncStore: new MemoryOwnSyncStore(() => messageStore.messages.values()),
    disappearingStore: new MemoryDisappearingStore(),
    files,
  };
  const exportDeps: HistoryExportDeps = {
    ...s,
    openFile: async (uri) => {
      const b = files.get(uri);
      if (!b) throw new Error("no file " + uri);
      return new MemoryRandomAccessFile(b.slice());
    },
  };
  const outputs = new Map<string, MemoryRandomAccessFile>();
  const importDeps = (now: () => number, items: ImportItem[]): HistoryImportDeps => ({
    ...s,
    now,
    record: async (i) => void items.push(...i),
    createOutputFile: async (id, _ext, size) => {
      const f = new MemoryRandomAccessFile(new Uint8Array(size));
      outputs.set(id, f);
      const uri = "mem://" + label + "/" + id;
      return {
        file: {
          get size() {
            return f.size;
          },
          read: (o, l) => f.read(o, l),
          write: (o, d) => f.write(o, d),
          close: async () => void files.set(uri, f.bytes().slice()),
        },
        uri,
      };
    },
    deleteFile: async (uri) => void files.delete(uri),
  });
  return { ...s, exportDeps, importDeps, outputs };
}
type Phone = ReturnType<typeof memPhone>;

async function chat(p: Phone, peerUserId = randomUUID()) {
  const id = randomUUID();
  await p.conversationStore.upsert({ id, peerUserId, peerUsername: "peer-" + peerUserId.slice(0, 4), peerDeviceId: randomUUID(), lastMessagePreview: "", lastMessageAt: 0, unreadCount: 0 });
  return { id, peerUserId };
}

async function group(p: Phone, me: string, other: string) {
  const id = randomUUID();
  await p.groupStore.upsertGroup({ id, encryptedMetadata: null, title: "Title " + id.slice(0, 4), titleUpdatedAt: 1200, titleActorUserId: me, createdByUserId: me, createdAt: 1000, myRole: "admin", lastMessagePreview: "", lastMessageAt: 0, unreadCount: 0 });
  await p.groupStore.upsertMember({ groupId: id, userId: me, username: "me", role: "admin", joinedAt: 1000, leftAt: null });
  await p.groupStore.upsertMember({ groupId: id, userId: other, username: "other", role: "member", joinedAt: 1001, leftAt: null });
  return id;
}

async function msg(p: Phone, conversationId: string, o: Partial<LocalMessage> & { at: number }): Promise<LocalMessage> {
  const m: LocalMessage = {
    id: randomUUID(),
    clientId: randomUUID(),
    conversationId,
    direction: "incoming",
    kind: "text",
    plaintext: "text " + o.at,
    status: o.direction === "outgoing" ? "sent" : "delivered",
    senderDeviceId: randomUUID(),
    senderUserId: randomUUID(),
    createdAt: o.at,
    serverEnvelopeId: randomUUID(),
    ...o,
  };
  await p.messageStore.insert(m);
  return m;
}

/** A media message with its at-rest file in the "packed" (sent) or "fixed-slot" (downloaded) layout. */
async function media(p: Phone, conversationId: string, at: number, layout: "packed" | "fixed", o: Partial<LocalMessage> = {}) {
  const attachmentId = randomUUID();
  const key = generateMediaKey();
  const noncePrefix = generateNoncePrefix();
  const chunkSize = 1000;
  const plain = new Uint8Array(2500).map((_, i) => (i * 7) & 255);
  const chunkCount = 3;
  const cts: Uint8Array[] = [];
  for (let i = 0; i < chunkCount; i++) {
    cts.push(encryptChunk({ key, noncePrefix, attachmentId, chunkIndex: i, chunkCount, plaintextSize: plain.length, plaintext: plain.subarray(i * chunkSize, Math.min(plain.length, (i + 1) * chunkSize)) }));
  }
  const file = layout === "packed" ? packCipherChunks(cts) : Uint8Array.from(cts.flatMap((c) => [...c]));
  const uri = "mem://" + p.label + "/" + attachmentId;
  p.files.set(uri, file);
  const m = await msg(p, conversationId, { at, kind: "image", plaintext: "", attachmentId, status: "available", ...o });
  const row: LocalAttachment = {
    attachmentId,
    messageId: m.id,
    kind: "image",
    mimeType: "image/jpeg",
    fileName: "pic.jpg",
    thumbnail: new Uint8Array([1, 2, 3]),
    plainSizeBytes: plain.length,
    width: 10,
    height: 20,
    chunkSize,
    chunkCount,
    mediaKey: key,
    noncePrefix,
    localUri: uri,
    atRestEncrypted: true,
    transferState: "available",
    uploadedChunks: [],
    downloadedChunks: [0, 1, 2],
    createdAt: at,
    updatedAt: at,
  };
  await p.attachmentStore.upsert(row);
  return { m, row, cts, file };
}

/** Export A → chunks (with segment cuts) → import into B. */
async function transfer(a: Phone, b: Phone, opts: { mode?: MediaMode; now?: number; cursor?: ExportCursor | null; items?: ImportItem[]; stopAfterMessages?: number } = {}) {
  const now = opts.now ?? Date.now();
  const items = opts.items ?? [];
  const imp = new HistoryImporter(b.importDeps(() => now, items));
  const w = new ArchiveWriter(300);
  const r = new ArchiveReader();
  let chunks: Uint8Array[] = [];
  let lastCursor: ExportCursor | null = opts.cursor ?? null;
  let n = 0;
  const flushSeg = async () => {
    chunks.push(...w.flush());
    for (const c of chunks) for (const rec of r.feed(c)) await imp.apply(rec);
    r.endSegment();
    chunks = [];
  };
  for await (const it of exportHistory(a.exportDeps, { mediaMode: opts.mode ?? "all", now, cursor: opts.cursor })) {
    if ("cursor" in it) {
      lastCursor = it.cursor;
      if (opts.stopAfterMessages !== undefined && ++n >= opts.stopAfterMessages) break;
      continue;
    }
    if (!("record" in it)) continue;
    chunks.push(...w.push(it.record));
    if (chunks.length >= 3) await flushSeg();
  }
  await flushSeg();
  await imp.finish();
  return { imp, items, cursor: lastCursor };
}

const texts = (p: Phone, conversationId: string) =>
  [...p.messageStore.messages.values()].filter((m) => m.conversationId === conversationId).sort((x, y) => x.createdAt - y.createdAt).map((m) => m.plaintext);

describe("history export → import", () => {
  it("copies 1:1 chats and groups alike: order, reactions, read state, receipts, members, group anchor", async () => {
    const a = memPhone("a");
    const b = memPhone("b");
    const me = randomUUID();
    const other = randomUUID();
    const c = await chat(a);
    const g = await group(a, me, other);
    const m1 = await msg(a, c.id, { at: 10, direction: "outgoing", senderUserId: me });
    const m2 = await msg(a, c.id, { at: 20, senderUserId: c.peerUserId });
    const m3 = await msg(a, c.id, { at: 30, senderUserId: c.peerUserId });
    await a.ownSyncStore.markRead([{ messageId: m2.id, conversationId: c.id, readAtMs: 25 }]);
    await a.reactionStore.apply(m1.id, "👍", c.peerUserId, "add");
    const g1 = await msg(a, g, { at: 11, direction: "outgoing", senderUserId: me });
    const g2 = await msg(a, g, { at: 21, senderUserId: other });
    await a.reactionStore.apply(g2.id, "❤️", me, "add");
    await a.groupReceiptStore.upsert({ groupId: g, clientMessageId: g1.clientId, fromUserId: other, fromDeviceId: randomUUID(), kind: "read", at: 15 });

    const { imp } = await transfer(a, b);
    expect(imp.stats).toMatchObject({ messages: 5, merged: 0, skipped: 0 });

    const bc = await b.conversationStore.getByPeer(c.peerUserId);
    expect(bc).not.toBeNull();
    expect(texts(b, bc!.id)).toEqual([m1, m2, m3].map((m) => m.plaintext));
    expect(texts(b, g)).toEqual([g1, g2].map((m) => m.plaintext));
    // Groups never show up as 1:1 chats; the group row, members and messages are there.
    expect((await b.conversationStore.listAll()).filter((x) => x.id === g || x.peerUserId === other)).toEqual([]);
    expect((await b.groupStore.getGroup(g))?.encryptedMetadata).toBeNull();
    expect((await b.groupStore.getGroup(g))?.title).toBe("Title " + g.slice(0, 4));
    expect((await b.groupStore.getGroup(g))?.titleUpdatedAt).toBe(1200);
    expect((await b.groupStore.listMembers(g, false)).map((x) => x.userId).sort()).toEqual([me, other].sort());
    // Reactions, read marks (badge = 1 unread: m3), receipts, previews — 1:1 and group alike.
    const bm1 = await b.messageStore.getByClientId(m1.clientId);
    const bg2 = await b.messageStore.getByClientId(g2.clientId);
    expect((await b.reactionStore.listForMessage(bm1!.id)).map((r) => r.emoji)).toEqual(["👍"]);
    expect((await b.reactionStore.listForMessage(bg2!.id)).map((r) => r.emoji)).toEqual(["❤️"]);
    expect(await b.ownSyncStore.isRead((await b.messageStore.getByClientId(m2.clientId))!.id)).toBe(true);
    expect(bc!.unreadCount).toBe(1);
    expect(bc!.lastMessagePreview).toBe(m3.plaintext);
    expect((await b.groupStore.getGroup(g))?.unreadCount).toBe(1);
    expect((await b.groupReceiptStore.listForMessage(g, g1.clientId)).map((r) => r.kind)).toEqual(["read"]);
    // Same ids end to end (client ids, envelope ids), statuses kept.
    expect(bm1).toMatchObject({ clientId: m1.clientId, serverEnvelopeId: m1.serverEnvelopeId, direction: "outgoing", status: "sent" });
  });

  it("disappearing: expired messages are never copied; running ones keep their absolute expiry; timers come along", async () => {
    const a = memPhone("a");
    const b = memPhone("b");
    const now = Date.now();
    const c = await chat(a);
    const gone = await msg(a, c.id, { at: now - 2 * DAY });
    const running = await msg(a, c.id, { at: now - DAY });
    const unshown = await msg(a, c.id, { at: now - 1000 });
    await a.disappearingStore.track({ messageId: gone.id, conversationId: c.id, isGroup: false, direction: "incoming", ttlSec: 3600, expiresAtMs: now - 5 });
    await a.disappearingStore.track({ messageId: running.id, conversationId: c.id, isGroup: false, direction: "incoming", ttlSec: 7 * 86400, expiresAtMs: now + 6 * DAY, displayedAtMs: now - DAY });
    await a.disappearingStore.track({ messageId: unshown.id, conversationId: c.id, isGroup: false, direction: "incoming", ttlSec: 3600, expiresAtMs: now + 20 * DAY });
    await a.disappearingStore.setTimer(c.id, { ttlSec: 3600, rev: 4, dev: "dev-a", updatedAt: now - 10 });

    const { imp } = await transfer(a, b, { now });
    expect(imp.stats.messages).toBe(2);
    expect(await b.messageStore.getByClientId(gone.clientId)).toBeNull();
    const br = (await b.messageStore.getByClientId(running.clientId))!;
    expect(await b.disappearingStore.get(br.id)).toMatchObject({ expiresAtMs: now + 6 * DAY, displayedAtMs: now - DAY, ttlSec: 7 * 86400 });
    const bu = (await b.messageStore.getByClientId(unshown.clientId))!;
    expect((await b.disappearingStore.get(bu.id))?.displayedAtMs).toBeUndefined();
    const bc = (await b.conversationStore.getByPeer(c.peerUserId))!;
    expect(await b.disappearingStore.getTimer(bc.id)).toMatchObject({ ttlSec: 3600, rev: 4 });

    // The importing phone re-checks with ITS clock: expired by the time it arrives → skipped.
    const late = memPhone("late");
    const r2 = await transfer(a, late, { now: now + 7 * DAY });
    expect(r2.imp.stats.messages).toBe(1);
    expect(await late.messageStore.getByClientId(running.clientId)).toBeNull();
    expect(await late.messageStore.getByClientId(unshown.clientId)).not.toBeNull();
  });

  it("is idempotent and merges into messages the phone already has (read, reactions, earlier expiry)", async () => {
    const a = memPhone("a");
    const b = memPhone("b");
    const now = Date.now();
    const c = await chat(a);
    const m = await msg(a, c.id, { at: now - 100 });
    await a.ownSyncStore.markRead([{ messageId: m.id, conversationId: c.id, readAtMs: now - 50 }]);
    await a.reactionStore.apply(m.id, "😂", c.peerUserId, "add");
    await a.disappearingStore.track({ messageId: m.id, conversationId: c.id, isGroup: false, direction: "incoming", ttlSec: 3600, expiresAtMs: now + 1000 });
    // B already has the same message (same client id), unread, with a later expiry and another reaction.
    const bc = await chat(b, c.peerUserId);
    const own = await msg(b, bc.id, { at: m.createdAt, clientId: m.clientId, plaintext: m.plaintext });
    await b.reactionStore.apply(own.id, "🔥", c.peerUserId, "add");
    await b.disappearingStore.track({ messageId: own.id, conversationId: bc.id, isGroup: false, direction: "incoming", ttlSec: 3600, expiresAtMs: now + 5000 });

    const first = await transfer(a, b, { now });
    expect(first.imp.stats).toMatchObject({ messages: 0, merged: 1 });
    const second = await transfer(a, b, { now });
    expect(second.imp.stats).toMatchObject({ messages: 0, merged: 1 });
    expect([...b.messageStore.messages.values()].filter((x) => x.clientId === m.clientId)).toHaveLength(1);
    expect(await b.ownSyncStore.isRead(own.id)).toBe(true);
    const rx = await b.reactionStore.listForMessage(own.id);
    expect(rx.map((r) => r.emoji).sort()).toEqual(["🔥", "😂"].sort());
    expect((await b.disappearingStore.get(own.id))?.expiresAtMs).toBe(now + 1000);
  });

  it("never brings back a message this phone already saw disappear (tombstone)", async () => {
    const a = memPhone("a");
    const b = memPhone("b");
    const c = await chat(a);
    const m = await msg(a, c.id, { at: 5 });
    await b.disappearingStore.addTombstones(tombstoneKeys(m), Date.now() + DAY);
    const { imp } = await transfer(a, b);
    expect(imp.stats).toMatchObject({ messages: 0, skipped: 1 });
    expect(await b.messageStore.getByClientId(m.clientId)).toBeNull();
  });

  it("unsent outgoing messages arrive as failed (nothing resends them by itself)", async () => {
    const a = memPhone("a");
    const b = memPhone("b");
    const c = await chat(a);
    const m = await msg(a, c.id, { at: 5, direction: "outgoing", status: "sending" });
    await transfer(a, b);
    expect((await b.messageStore.getByClientId(m.clientId))?.status).toBe("failed");
  });

  it("media: packed and fixed-slot files arrive byte-identical and verified; modes recent / previews", async () => {
    const now = Date.now();
    const a = memPhone("a");
    const c = await chat(a);
    const oldPacked = await media(a, c.id, now - 40 * DAY, "packed", { direction: "outgoing", status: "sent" });
    const newFixed = await media(a, c.id, now - DAY, "fixed");

    const all = memPhone("all");
    const r1 = await transfer(a, all, { now, mode: "all" });
    expect(r1.imp.stats.media).toBe(2);
    for (const x of [oldPacked, newFixed]) {
      const row = (await all.attachmentStore.get(x.row.attachmentId))!;
      expect(row).toMatchObject({ transferState: "available", atRestEncrypted: true, fileName: "pic.jpg", width: 10, height: 20 });
      // Written in the fixed-slot layout of a normal download.
      expect(all.files.get(row.localUri!)).toEqual(Uint8Array.from(x.cts.flatMap((ct) => [...ct])));
      expect(row.thumbnail).toEqual(new Uint8Array([1, 2, 3]));
    }
    expect((await all.messageStore.getByClientId(newFixed.m.clientId))?.status).toBe("available");

    const recent = memPhone("recent");
    await transfer(a, recent, { now, mode: "recent" });
    expect((await recent.attachmentStore.get(oldPacked.row.attachmentId))?.transferState).toBe("failed");
    expect((await recent.attachmentStore.get(newFixed.row.attachmentId))?.transferState).toBe("available");

    const previews = memPhone("previews");
    await transfer(a, previews, { now, mode: "previews" });
    const pv = (await previews.attachmentStore.get(newFixed.row.attachmentId))!;
    expect(pv).toMatchObject({ transferState: "failed" });
    expect(pv.localUri).toBeUndefined();
    expect(pv.thumbnail).toEqual(new Uint8Array([1, 2, 3]));
    expect((await previews.messageStore.getByClientId(newFixed.m.clientId))?.status).toBe("download_failed");
    expect(previews.files.size).toBe(0);

    // The estimate follows the mode.
    const eAll = await estimateHistoryBytes(a.exportDeps, "all", now);
    const ePrev = await estimateHistoryBytes(a.exportDeps, "previews", now);
    expect(eAll.bytes).toBeGreaterThan(ePrev.bytes);
    expect(eAll.messages).toBe(2);
  });

  it("media chunks that fail the attachment's own integrity check are refused", async () => {
    const a = memPhone("a");
    const b = memPhone("b");
    const c = await chat(a);
    const x = await media(a, c.id, 5, "fixed");
    const bad = x.file.slice();
    bad[10] ^= 1;
    a.files.set(x.row.localUri!, bad);
    await expect(transfer(a, b)).rejects.toThrow();
  });

  it("resume: a cursor continues after the last confirmed message without duplicates", async () => {
    const a = memPhone("a");
    const b = memPhone("b");
    const c = await chat(a);
    const g = await group(a, randomUUID(), randomUUID());
    for (let i = 0; i < 6; i++) await msg(a, c.id, { at: 100 + i });
    for (let i = 0; i < 4; i++) await msg(a, g, { at: 200 + i });
    const part = await transfer(a, b, { stopAfterMessages: 7 });
    expect(part.imp.stats.messages).toBeGreaterThanOrEqual(7);
    const rest = await transfer(a, b, { cursor: part.cursor });
    expect(rest.imp.stats.messages + part.imp.stats.messages).toBe(10);
    expect(rest.imp.stats.merged).toBe(0);
    expect(b.messageStore.messages.size).toBe(10);
  });

  it("cancel rollback removes exactly what the import created", async () => {
    const a = memPhone("a");
    const b = memPhone("b");
    const now = Date.now();
    const c = await chat(a);
    const g = await group(a, randomUUID(), randomUUID());
    const shared = await msg(a, c.id, { at: 1 });
    await msg(a, c.id, { at: 2 });
    await msg(a, g, { at: 3 });
    const x = await media(a, c.id, 4, "packed");
    const other = await chat(b);
    const keep = await msg(b, other.id, { at: 9 });
    const bc = await chat(b, c.peerUserId);
    const pre = await msg(b, bc.id, { at: shared.createdAt, clientId: shared.clientId });

    const items: ImportItem[] = [];
    await transfer(a, b, { now, items });
    expect(b.messageStore.messages.size).toBe(5); // 2 of B's own + 3 new (the shared one merged)
    await rollbackImport(b.importDeps(() => now, []), items);
    expect([...b.messageStore.messages.values()].map((m) => m.id).sort()).toEqual([keep.id, pre.id].sort());
    expect(await b.groupStore.getGroup(g)).toBeNull();
    expect(await b.attachmentStore.get(x.row.attachmentId)).toBeNull();
    expect(b.files.size).toBe(0);
    expect(await b.conversationStore.getById(bc.id)).not.toBeNull(); // existed before, still has a message
  });
  it("cancel rollback also removes member rows the import added to a group this phone already had (Round 3 journal)", async () => {
    const a = memPhone("a");
    const b = memPhone("b");
    const now = Date.now();
    const me = randomUUID();
    const newcomer = randomUUID();
    const g = await group(a, me, newcomer);
    await msg(a, g, { at: 3 });
    // B already has the group with only "me".
    await b.groupStore.upsertGroup({ id: g, encryptedMetadata: "m", createdByUserId: me, createdAt: 1000, myRole: "admin", lastMessagePreview: "", lastMessageAt: 0, unreadCount: 0 });
    await b.groupStore.upsertMember({ groupId: g, userId: me, username: "me", role: "admin", joinedAt: 1000, leftAt: null });
    const items: ImportItem[] = [];
    await transfer(a, b, { now, items });
    expect((await b.groupStore.listMembers(g, false)).map((m) => m.userId).sort()).toEqual([me, newcomer].sort());
    expect(items.some((i) => i.kind === "member")).toBe(true);
    await rollbackImport(b.importDeps(() => now, []), items);
    expect((await b.groupStore.listMembers(g, false)).map((m) => m.userId)).toEqual([me]);
    expect(await b.groupStore.getGroup(g)).not.toBeNull();
  });
});
