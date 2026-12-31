/**
 * Single-flight through MediaTransferService: concurrent downloads of one attachment (auto-download
 * on arrival, resumeInterrupted after reconnect, history fetch, manual tap) fetch each chunk once;
 * a resume of an outgoing message whose send is still uploading does not upload the chunks again.
 */
import { describe, expect, it } from "vitest";

import { encryptChunk, generateMediaKey, generateNoncePrefix, plainChunkLength } from "@/lib/crypto/media-aead";
import type { AttachmentsApi } from "@/lib/api/attachments-api";
import { MemoryRandomAccessFile } from "@/lib/media/random-access-file";
import { MediaTransferService } from "@/lib/media/media-transfer";
import { cleanRecording } from "@/lib/test/media-fixtures";
import {
  MemoryAttachmentStore,
  MemoryConversationStore,
  MemoryIdentityStore,
  MemoryMessageStore,
} from "@/lib/test/memory-stores";
import type { LocalAttachment } from "@/lib/db/types";

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

async function incomingFixture() {
  const attachmentId = crypto.randomUUID();
  const plain = new Uint8Array(24).map((_, i) => i + 1);
  const key = generateMediaKey();
  const noncePrefix = generateNoncePrefix();
  const chunkSize = 8;
  const chunkCount = Math.ceil(plain.length / chunkSize);
  const relay = new Map<number, Uint8Array>();
  for (let i = 0; i < chunkCount; i++) {
    const len = plainChunkLength(plain.length, chunkSize, i, chunkCount);
    relay.set(i, encryptChunk({ key, noncePrefix, attachmentId, chunkIndex: i, chunkCount, plaintextSize: plain.length, plaintext: plain.subarray(i * chunkSize, i * chunkSize + len) }));
  }
  const gate = deferred();
  const calls = { status: 0, chunks: [] as number[], complete: 0, fail: false };
  const attachmentsApi = {
    getStatus: async () => {
      calls.status++;
      return { attachmentId, sizeBytes: plain.length, chunkSizeBytes: chunkSize, chunkCount, uploadedChunks: [...relay.keys()], status: "ready", expiresAt: new Date(Date.now() + 1000).toISOString() };
    },
    getAnonymousChunk: async (_id: string, index: number) => {
      calls.chunks.push(index);
      await gate.promise;
      if (calls.fail) throw new Error("network down");
      return relay.get(index)!;
    },
    downloadComplete: async () => {
      calls.complete++;
    },
  } as unknown as AttachmentsApi;
  const messageStore = new MemoryMessageStore();
  const attachmentStore = new MemoryAttachmentStore();
  const messageId = crypto.randomUUID();
  await messageStore.insert({ id: messageId, clientId: crypto.randomUUID(), conversationId: crypto.randomUUID(), direction: "incoming", kind: "video", plaintext: "", status: "delivered", senderDeviceId: crypto.randomUUID(), createdAt: 1, attachmentId });
  await attachmentStore.upsert({ attachmentId, messageId, kind: "video", mimeType: "video/mp4", plainSizeBytes: plain.length, chunkSize, chunkCount, mediaKey: key, noncePrefix, downloadToken: "test-download-token", transferState: "pending", uploadedChunks: [], downloadedChunks: [], createdAt: 1, updatedAt: 1 });
  const media = new MediaTransferService(
    attachmentsApi, messageStore, attachmentStore, new MemoryConversationStore(), new MemoryIdentityStore(),
    async () => ({ envelopeId: crypto.randomUUID() }),
    {
      openExistingFile: async () => { throw new Error("no source"); },
      createOutputFile: async (_id, _ext, size) => ({ file: new MemoryRandomAccessFile(new Uint8Array(size)), uri: "mem://out" }),
    },
  );
  return { media, attachmentId, chunkCount, gate, calls, attachmentStore };
}

describe("single-flight media downloads", () => {
  it("concurrent downloads of the same attachment fetch each chunk once and report download-complete once", async () => {
    const f = await incomingFixture();
    const a = f.media.downloadAttachment(f.attachmentId); // auto-download
    const b = f.media.downloadAttachment(f.attachmentId); // manual tap
    const c = f.media.resumeInterrupted(); // reconnect resume
    f.gate.resolve();
    await Promise.all([a, b, c]);
    expect([...f.calls.chunks].sort((a, b) => a - b)).toEqual(Array.from({ length: f.chunkCount }, (_, i) => i));
    expect(f.calls.complete).toBe(0);
    expect((await f.attachmentStore.get(f.attachmentId))?.transferState).toBe("available");
  });

  it("a failed download is not cached: the next call downloads again", async () => {
    const f = await incomingFixture();
    f.calls.fail = true;
    f.gate.resolve();
    await expect(f.media.downloadAttachment(f.attachmentId)).rejects.toThrow();
    f.calls.fail = false;
    const before = f.calls.chunks.length;
    await f.media.downloadAttachment(f.attachmentId);
    expect(f.calls.chunks.length).toBeGreaterThan(before);
    expect((await f.attachmentStore.get(f.attachmentId))?.transferState).toBe("available");
  });

  it("clearTransferFlights (lock) lets a later download start again", async () => {
    const f = await incomingFixture();
    const a = f.media.downloadAttachment(f.attachmentId);
    f.media.clearTransferFlights();
    const b = f.media.downloadAttachment(f.attachmentId);
    f.gate.resolve();
    await Promise.allSettled([a, b]);
    expect(f.calls.status).toBeGreaterThanOrEqual(2);
  });
});

describe("single-flight outgoing uploads", () => {
  it("resumeInterrupted during an ongoing send does not upload the same chunks twice", async () => {
    const plain = cleanRecording({ seed: 7 });
    const conversationId = crypto.randomUUID();
    const attachmentId = crypto.randomUUID();
    const chunkSize = 16;
    const chunkCount = Math.ceil(plain.length / chunkSize);
    const puts: number[] = [];
    const gate = deferred();
    const relay = new Map<number, Uint8Array>();
    const attachmentsApi = {
      create: async () => ({ attachmentId, chunkSizeBytes: chunkSize, chunkCount, expiresAt: new Date(Date.now() + 86_400_000).toISOString() }),
      putChunk: async (_id: string, index: number, bytes: Uint8Array) => {
        puts.push(index);
        await gate.promise;
        relay.set(index, new Uint8Array(bytes));
      },
      complete: async () => undefined,
      getStatus: async () => ({ attachmentId, sizeBytes: plain.length, chunkSizeBytes: chunkSize, chunkCount, uploadedChunks: [...relay.keys()], status: "uploading", expiresAt: new Date(Date.now() + 86_400_000).toISOString() }),
    } as unknown as AttachmentsApi;
    const identityStore = new MemoryIdentityStore();
    identityStore.local = { userId: crypto.randomUUID(), deviceId: crypto.randomUUID(), username: "me", registrationId: 1, identityKeyPublic: new Uint8Array(32) };
    const conversationStore = new MemoryConversationStore();
    await conversationStore.upsert({ id: conversationId, peerUserId: crypto.randomUUID(), peerUsername: "peer", peerDeviceId: crypto.randomUUID(), lastMessagePreview: "", lastMessageAt: 0, unreadCount: 0 });
    const messageStore = new MemoryMessageStore();
    const attachmentStore = new MemoryAttachmentStore();
    const media = new MediaTransferService(
      attachmentsApi, messageStore, attachmentStore, conversationStore, identityStore,
      async () => ({ envelopeId: crypto.randomUUID() }),
      {
        openExistingFile: async () => new MemoryRandomAccessFile(plain),
        createOutputFile: async (id, _ext, size) => ({ file: new MemoryRandomAccessFile(new Uint8Array(size)), uri: "mem://" + id }),
      },
    );
    const send = media.sendOutgoingMedia({ conversationId, uri: "mem://source", kind: "video", mimeType: "video/mp4" });
    // Wait until the send is uploading its first chunk.
    for (let i = 0; i < 200 && puts.length === 0; i++) await new Promise((r) => setTimeout(r, 5));
    expect(puts.length).toBe(1);
    const resume = media.resumeInterrupted();
    await new Promise((r) => setTimeout(r, 20));
    gate.resolve();
    await Promise.all([send, resume]);
    expect([...puts].sort((a, b) => a - b)).toEqual(Array.from({ length: chunkCount }, (_, i) => i));
    const rows = await attachmentStore.listIncomplete();
    expect(rows.filter((r: LocalAttachment) => r.transferState === "uploading")).toHaveLength(0);
  });
});
