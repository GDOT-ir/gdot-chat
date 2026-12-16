/**
 * Phase 3 round 1b follow-up — media the old phone never downloaded. Before copying, the exporter
 * asks the fetcher to download it (all / last 30 days only, never previews-only); media the server
 * no longer has is marked "gone" and imported as "unavailable" ("no longer available"); failures
 * and timeouts only skip that file. 1:1 and group media are treated the same. Fresh phones,
 * chats and attachments per test.
 */
import { randomUUID } from "node:crypto";

import { describe, expect, it } from "vitest";

import { encryptChunk, generateMediaKey, generateNoncePrefix } from "@/lib/crypto/media-aead";
import { MemoryGroupStore } from "@/lib/db/group-store";
import type { LocalAttachment, LocalMessage } from "@/lib/db/types";
import { ArchiveReader, ArchiveWriter, type ArchiveRecord } from "@/lib/history/history-archive";
import { createMissingMediaFetcher } from "@/lib/history/fetch-missing-media";
import { estimateHistoryBytes, exportHistory, type HistoryExportDeps, type MissingMediaResult } from "@/lib/history/history-exporter";
import { HistoryImporter, type ImportItem } from "@/lib/history/history-importer";
import type { MediaMode } from "@/lib/history/history-protocol";
import { MemoryRandomAccessFile } from "@/lib/media/random-access-file";
import { MemoryAttachmentStore, MemoryConversationStore, MemoryMessageStore, MemoryReactionStore } from "@/lib/test/memory-stores";

const DAY = 86_400_000;

function phone() {
  const files = new Map<string, Uint8Array>();
  const s = {
    messageStore: new MemoryMessageStore(),
    conversationStore: new MemoryConversationStore(),
    groupStore: new MemoryGroupStore(),
    reactionStore: new MemoryReactionStore(),
    attachmentStore: new MemoryAttachmentStore(),
  };
  const exportDeps: HistoryExportDeps = {
    ...s,
    openFile: async (uri) => {
      const b = files.get(uri);
      if (!b) throw new Error("no file " + uri);
      return new MemoryRandomAccessFile(b.slice());
    },
  };
  const importDeps = (items: ImportItem[]) => ({
    ...s,
    now: () => Date.now(),
    record: async (i: ImportItem[]) => void items.push(...i),
    createOutputFile: async (id: string, _ext: string, size: number) => {
      const f = new MemoryRandomAccessFile(new Uint8Array(size));
      const uri = "mem://b/" + id;
      return {
        file: {
          get size() {
            return f.size;
          },
          read: (o: number, l: number) => f.read(o, l),
          write: (o: number, d: Uint8Array) => f.write(o, d),
          close: async () => void files.set(uri, f.bytes().slice()),
        },
        uri,
      };
    },
    deleteFile: async (uri: string) => void files.delete(uri),
  });
  return { ...s, files, exportDeps, importDeps };
}
type Phone = ReturnType<typeof phone>;

async function chat(p: Phone, isGroup: boolean) {
  const id = randomUUID();
  if (isGroup) {
    await p.groupStore.upsertGroup({ id, encryptedMetadata: null, createdByUserId: "u", createdAt: 1, myRole: "member", lastMessagePreview: "", lastMessageAt: 0, unreadCount: 0 });
  } else {
    await p.conversationStore.upsert({ id, peerUserId: randomUUID(), peerUsername: "peer", peerDeviceId: randomUUID(), lastMessagePreview: "", lastMessageAt: 0, unreadCount: 0 });
  }
  return id;
}

/** An incoming media message this phone never downloaded (no local file). */
async function missingMedia(p: Phone, conversationId: string, at: number, isGroup: boolean) {
  const attachmentId = randomUUID();
  const m: LocalMessage = { id: randomUUID(), clientId: randomUUID(), conversationId, direction: "incoming", kind: "voice", plaintext: "", status: "delivered", senderDeviceId: randomUUID(), createdAt: at, attachmentId };
  await p.messageStore.insert(m);
  const row: LocalAttachment = {
    attachmentId,
    messageId: m.id,
    kind: "voice",
    mimeType: "audio/mp4",
    plainSizeBytes: 2500,
    chunkSize: 1000,
    chunkCount: 3,
    mediaKey: generateMediaKey(),
    noncePrefix: generateNoncePrefix(),
    transferState: "pending",
    uploadedChunks: [],
    downloadedChunks: [],
    createdAt: at,
    updatedAt: at,
    ...(isGroup ? { groupId: conversationId } : {}),
  };
  await p.attachmentStore.upsert(row);
  return row;
}

/** What the real download leaves behind: fixed-slot at-rest cipher chunks, state available. */
async function finishDownload(p: Phone, row: LocalAttachment) {
  const cts: Uint8Array[] = [];
  for (let i = 0; i < row.chunkCount; i++) {
    const plain = new Uint8Array(Math.min(row.chunkSize, row.plainSizeBytes - i * row.chunkSize)).fill(i + 1);
    cts.push(encryptChunk({ key: row.mediaKey, noncePrefix: row.noncePrefix, attachmentId: row.attachmentId, chunkIndex: i, chunkCount: row.chunkCount, plaintextSize: row.plainSizeBytes, plaintext: plain }));
  }
  const uri = "mem://a/" + row.attachmentId;
  p.files.set(uri, Uint8Array.from(cts.flatMap((c) => [...c])));
  await p.attachmentStore.upsert({ ...row, localUri: uri, atRestEncrypted: true, transferState: "available", downloadedChunks: [0, 1, 2] });
  return cts;
}

async function records(p: Phone, mode: MediaMode, now = Date.now()): Promise<ArchiveRecord[]> {
  const out: ArchiveRecord[] = [];
  for await (const it of exportHistory(p.exportDeps, { mediaMode: mode, now })) if ("record" in it) out.push(it.record);
  return out;
}

async function importInto(b: Phone, recs: ArchiveRecord[]) {
  const imp = new HistoryImporter(b.importDeps([]));
  const w = new ArchiveWriter(4096);
  const r = new ArchiveReader();
  const chunks = recs.flatMap((x) => w.push(x));
  chunks.push(...w.flush());
  for (const c of chunks) for (const rec of r.feed(c)) await imp.apply(rec);
  r.endSegment();
}

describe.each([
  { name: "1:1", isGroup: false },
  { name: "group", isGroup: true },
])("undownloaded media — $name", ({ isGroup }) => {
  it("is downloaded before it is copied and arrives playable on the new phone", async () => {
    const a = phone();
    const id = await chat(a, isGroup);
    const row = await missingMedia(a, id, Date.now() - 1000, isGroup);
    const asked: string[] = [];
    let cts: Uint8Array[] = [];
    a.exportDeps.fetchMissingMedia = async (att) => {
      asked.push(att.attachmentId);
      cts = await finishDownload(a, att);
      return "available";
    };
    const recs = await records(a, "all");
    expect(asked).toEqual([row.attachmentId]);
    const att = recs.find((r) => r.k === "att");
    expect(att && att.k === "att" && att.v.data).toBe(true);
    const data = recs.filter((r) => r.k === "attdata");
    expect(data.map((d) => (d.k === "attdata" ? [...d.bytes] : []))).toEqual(cts.map((c) => [...c]));

    const b = phone();
    await importInto(b, recs);
    expect(await b.attachmentStore.get(row.attachmentId)).toMatchObject({ transferState: "available", atRestEncrypted: true });
  });

  it("gone on the server → marked gone → imported as 'unavailable'", async () => {
    const a = phone();
    const id = await chat(a, isGroup);
    const row = await missingMedia(a, id, Date.now() - 1000, isGroup);
    a.exportDeps.fetchMissingMedia = async () => "gone";
    const recs = await records(a, "all");
    const att = recs.find((r) => r.k === "att");
    expect(att && att.k === "att" ? { data: att.v.data, gone: att.v.gone } : null).toEqual({ data: false, gone: true });
    const b = phone();
    await importInto(b, recs);
    expect((await b.attachmentStore.get(row.attachmentId))?.transferState).toBe("unavailable");
  });

  it("a failed download or a throwing fetcher copies the descriptor only (not 'gone') and does not stop the export", async () => {
    for (const fetcher of [async (): Promise<MissingMediaResult> => "failed", async (): Promise<MissingMediaResult> => { throw new Error("offline"); }]) {
      const a = phone();
      const id = await chat(a, isGroup);
      const row = await missingMedia(a, id, Date.now() - 1000, isGroup);
      a.exportDeps.fetchMissingMedia = fetcher;
      const recs = await records(a, "all");
      expect(recs.filter((r) => r.k === "msg")).toHaveLength(1);
      const att = recs.find((r) => r.k === "att");
      expect(att && att.k === "att" ? { data: att.v.data, gone: att.v.gone } : null).toEqual({ data: false, gone: undefined });
      const b = phone();
      await importInto(b, recs);
      expect((await b.attachmentStore.get(row.attachmentId))?.transferState).toBe("failed");
    }
  });

  it("previews-only never downloads; 'last 30 days' skips older media; media already on the phone is not fetched again", async () => {
    const a = phone();
    const id = await chat(a, isGroup);
    const now = Date.now();
    await missingMedia(a, id, now - 1000, isGroup);
    await missingMedia(a, id, now - 40 * DAY, isGroup);
    const asked: string[] = [];
    a.exportDeps.fetchMissingMedia = async (att) => {
      asked.push(att.attachmentId);
      return "gone";
    };
    await records(a, "previews", now);
    expect(asked).toEqual([]);
    const recent = await records(a, "recent", now);
    expect(asked).toHaveLength(1);
    expect(recent.filter((r) => r.k === "att" && r.v.gone)).toHaveLength(1);
    // The size estimate never downloads.
    asked.length = 0;
    const est = await estimateHistoryBytes(a.exportDeps, "all", now);
    expect(asked).toEqual([]);
    expect(est.bytes).toBeGreaterThan(5000);
  });
});

describe("createMissingMediaFetcher", () => {
  const row = (state: LocalAttachment["transferState"]): LocalAttachment => ({
    attachmentId: randomUUID(),
    messageId: randomUUID(),
    kind: "voice",
    mimeType: "audio/mp4",
    plainSizeBytes: 10,
    chunkSize: 10,
    chunkCount: 1,
    mediaKey: new Uint8Array(32),
    noncePrefix: new Uint8Array(8),
    transferState: state,
    uploadedChunks: [],
    downloadedChunks: [],
    createdAt: 1,
    updatedAt: 1,
    ...(state === "available" ? { localUri: "mem://x", atRestEncrypted: true } : {}),
  });

  async function run(download: () => Promise<void>, after: LocalAttachment["transferState"], status?: () => Promise<unknown>, timeoutMs = 1000) {
    const store = new MemoryAttachmentStore();
    const r = row("pending");
    await store.upsert(r);
    const f = createMissingMediaFetcher({
      downloadAttachment: async () => {
        await download();
        await store.upsert({ ...r, ...row(after), attachmentId: r.attachmentId, messageId: r.messageId });
      },
      attachmentStore: store,
      getStatus: status,
      timeoutMs,
    });
    return f(r);
  }

  it("available after a successful download", async () => {
    expect(await run(async () => undefined, "available")).toBe("available");
  });

  it("'no longer available' from the download → gone", async () => {
    expect(await run(async () => { throw new Error("This media is no longer available on the server."); }, "failed")).toBe("gone");
    expect(await run(async () => { throw Object.assign(new Error("x"), { status: 404 }); }, "failed")).toBe("gone");
  });

  it("another failure → gone only if the relay says the copy is gone, else failed", async () => {
    expect(await run(async () => { throw new Error("network"); }, "failed", async () => { throw Object.assign(new Error("nf"), { status: 404 }); })).toBe("gone");
    expect(await run(async () => { throw new Error("network"); }, "failed", async () => ({}))).toBe("failed");
    expect(await run(async () => { throw new Error("network"); }, "failed")).toBe("failed");
  });

  it("a download that never finishes times out → failed", async () => {
    const started = Date.now();
    expect(await run(() => new Promise(() => undefined), "pending", undefined, 30)).toBe("failed");
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it("a download that ends without a usable file → failed", async () => {
    expect(await run(async () => undefined, "failed")).toBe("failed");
  });
});
