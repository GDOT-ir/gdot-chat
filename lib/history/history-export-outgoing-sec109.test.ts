/**
 * SEC-109 — history export / backup must never fetch an OUTGOING attachment from the relay.
 * The missing-media fetch uses this phone's authenticated download path (Bearer JWT); for media
 * this phone sent anonymously (sealed sender) that would link the account to the anonymous upload.
 * Fresh in-memory phones, chats and attachments per test.
 */
import { randomUUID } from "node:crypto";

import { describe, expect, it, vi } from "vitest";

import { encryptChunk, generateMediaKey, generateNoncePrefix } from "@/lib/crypto/media-aead";
import { MemoryGroupStore } from "@/lib/db/group-store";
import type { LocalAttachment, LocalMessage, MessageDirection } from "@/lib/db/types";
import { createMissingMediaFetcher } from "@/lib/history/fetch-missing-media";
import { estimateHistoryBytes, exportHistory, type HistoryExportDeps } from "@/lib/history/history-exporter";
import type { MediaMode } from "@/lib/history/history-protocol";
import { MemoryRandomAccessFile } from "@/lib/media/random-access-file";
import { MemoryAttachmentStore, MemoryConversationStore, MemoryMessageStore, MemoryReactionStore } from "@/lib/test/memory-stores";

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
  return { ...s, files, exportDeps };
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

/** A media message whose local .genc is missing (e.g. an anonymous sealed-sender upload). */
async function mediaWithoutLocalFile(p: Phone, conversationId: string, direction: MessageDirection, isGroup: boolean, state: LocalAttachment["transferState"] = "pending") {
  const attachmentId = randomUUID();
  const at = Date.now() - 1000;
  const m: LocalMessage = { id: randomUUID(), clientId: randomUUID(), conversationId, direction, kind: "voice", plaintext: "", status: direction === "incoming" ? "delivered" : "sent", senderDeviceId: randomUUID(), createdAt: at, attachmentId };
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
    transferState: state,
    uploadedChunks: [],
    downloadedChunks: [],
    createdAt: at,
    updatedAt: at,
    ...(isGroup ? { groupId: conversationId } : {}),
  };
  await p.attachmentStore.upsert(row);
  return row;
}

async function finishDownload(p: Phone, row: LocalAttachment) {
  const cts: Uint8Array[] = [];
  for (let i = 0; i < row.chunkCount; i++) {
    const plain = new Uint8Array(Math.min(row.chunkSize, row.plainSizeBytes - i * row.chunkSize)).fill(i + 1);
    cts.push(encryptChunk({ key: row.mediaKey, noncePrefix: row.noncePrefix, attachmentId: row.attachmentId, chunkIndex: i, chunkCount: row.chunkCount, plaintextSize: row.plainSizeBytes, plaintext: plain }));
  }
  const uri = "mem://a/" + row.attachmentId;
  p.files.set(uri, Uint8Array.from(cts.flatMap((c) => [...c])));
  await p.attachmentStore.upsert({ ...row, localUri: uri, atRestEncrypted: true, transferState: "available", downloadedChunks: [0, 1, 2] });
}

async function exportAll(p: Phone, mode: MediaMode = "all") {
  const recs = [];
  for await (const it of exportHistory(p.exportDeps, { mediaMode: mode, now: Date.now() })) if ("record" in it) recs.push(it.record);
  return recs;
}

describe.each([
  { name: "1:1", isGroup: false },
  { name: "group", isGroup: true },
])("SEC-109 history export — $name", ({ isGroup }) => {
  it("never asks the fetcher for an outgoing attachment whose local .genc is missing, but still fetches incoming ones", async () => {
    const p = phone();
    const id = await chat(p, isGroup);
    const out = await mediaWithoutLocalFile(p, id, "outgoing", isGroup);
    const inc = await mediaWithoutLocalFile(p, id, "incoming", isGroup);
    const asked: string[] = [];
    p.exportDeps.fetchMissingMedia = async (att) => {
      asked.push(att.attachmentId);
      await finishDownload(p, att);
      return "available";
    };
    const recs = await exportAll(p);
    expect(asked).toEqual([inc.attachmentId]);
    expect(asked).not.toContain(out.attachmentId);
    // The outgoing descriptor is still copied (without data), and the export completes.
    const atts = recs.filter((r) => r.k === "att");
    expect(atts).toHaveLength(2);
    expect(recs.filter((r) => r.k === "msg")).toHaveLength(2);
  });

  it("outgoing attachments in 'failed' or 'ready' state are not fetched either", async () => {
    for (const state of ["failed", "ready"] as const) {
      const p = phone();
      const id = await chat(p, isGroup);
      await mediaWithoutLocalFile(p, id, "outgoing", isGroup, state);
      const fetcher = vi.fn(async () => "available" as const);
      p.exportDeps.fetchMissingMedia = fetcher;
      await exportAll(p);
      await exportAll(p, "recent");
      expect(fetcher).not.toHaveBeenCalled();
    }
  });

  it("the size estimate does not count an outgoing attachment that will never be fetched", async () => {
    const p = phone();
    const id = await chat(p, isGroup);
    await mediaWithoutLocalFile(p, id, "outgoing", isGroup);
    p.exportDeps.fetchMissingMedia = async () => "available";
    const outOnly = await estimateHistoryBytes(p.exportDeps, "all", Date.now());
    const q = phone();
    const qid = await chat(q, isGroup);
    await mediaWithoutLocalFile(q, qid, "incoming", isGroup);
    q.exportDeps.fetchMissingMedia = async () => "available";
    const inOnly = await estimateHistoryBytes(q.exportDeps, "all", Date.now());
    expect(inOnly.bytes).toBeGreaterThan(outOnly.bytes);
  });

  it("end-to-end through the real fetcher: outgoing media triggers no authenticated download or status call", async () => {
    const p = phone();
    const id = await chat(p, isGroup);
    const out = await mediaWithoutLocalFile(p, id, "outgoing", isGroup);
    const inc = await mediaWithoutLocalFile(p, id, "incoming", isGroup);
    const downloadAttachment = vi.fn(async (attachmentId: string) => {
      const row = (await p.attachmentStore.get(attachmentId))!;
      await finishDownload(p, row);
    });
    const getStatus = vi.fn(async () => ({}));
    p.exportDeps.fetchMissingMedia = createMissingMediaFetcher({ downloadAttachment, attachmentStore: p.attachmentStore, messageStore: p.messageStore, getStatus });
    const recs = await exportAll(p);
    expect(downloadAttachment.mock.calls.map((c) => c[0])).toEqual([inc.attachmentId]);
    expect(getStatus).not.toHaveBeenCalled();
    expect((await p.attachmentStore.get(out.attachmentId))?.transferState).toBe("pending");
    expect(recs.filter((r) => r.k === "attdata")).toHaveLength(inc.chunkCount);
  });
});

describe("SEC-109 createMissingMediaFetcher defense-in-depth", () => {
  async function setup(direction: MessageDirection | null) {
    const p = phone();
    const id = await chat(p, false);
    const row = direction ? await mediaWithoutLocalFile(p, id, direction, false) : await mediaWithoutLocalFile(p, id, "incoming", false);
    if (!direction) await p.attachmentStore.upsert({ ...row, messageId: randomUUID() });
    const downloadAttachment = vi.fn(async () => {
      throw new Error("network");
    });
    const getStatus = vi.fn(async () => ({}));
    const f = createMissingMediaFetcher({ downloadAttachment, attachmentStore: p.attachmentStore, messageStore: p.messageStore, getStatus });
    return { row: (await p.attachmentStore.get(row.attachmentId))!, f, downloadAttachment, getStatus };
  }

  it("refuses an outgoing attachment without calling downloadAttachment or getStatus", async () => {
    const x = await setup("outgoing");
    expect(await x.f(x.row)).toBe("failed");
    expect(x.downloadAttachment).not.toHaveBeenCalled();
    expect(x.getStatus).not.toHaveBeenCalled();
  });

  it("refuses an attachment whose message cannot be found", async () => {
    const x = await setup(null);
    expect(await x.f(x.row)).toBe("failed");
    expect(x.downloadAttachment).not.toHaveBeenCalled();
    expect(x.getStatus).not.toHaveBeenCalled();
  });

  it("still downloads incoming attachments (and may probe status on failure)", async () => {
    const x = await setup("incoming");
    expect(await x.f(x.row)).toBe("failed");
    expect(x.downloadAttachment).toHaveBeenCalledWith(x.row.attachmentId);
    expect(x.getStatus).toHaveBeenCalledWith(x.row.attachmentId);
  });
});
