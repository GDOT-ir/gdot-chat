/**
 * Phase 2 round 7 API test: MediaTransferService strips metadata before anything is encrypted
 * or uploaded, the same for 1:1 and group sends and for resumed uploads; and refuses (fail
 * closed) when it cannot: nothing stored, nothing uploaded, nothing sent, recording deleted.
 * Mock attachments API that keeps the wire chunks; fresh ids and files per test.
 */
import { describe, expect, it } from "vitest";

import type { AttachmentsApi } from "@/lib/api/attachments-api";
import { decryptChunk, generateMediaKey, generateNoncePrefix } from "@/lib/crypto/media-aead";
import type { LocalAttachment } from "@/lib/db/types";
import { MediaTransferService } from "@/lib/media/media-transfer";
import { MemoryRandomAccessFile } from "@/lib/media/random-access-file";
import { parseSignalPlaintext } from "@/lib/protocol/payload";
import { containsPrivateMarkers, dirtyRecording, patternBytes } from "@/lib/test/media-fixtures";
import { MemoryAttachmentStore, MemoryConversationStore, MemoryIdentityStore, MemoryMessageStore } from "@/lib/test/memory-stores";

import { auditMp4 } from "./audit-mp4";
import { METADATA_STRIP_FAILED_TEXT, MetadataStripError, sanitizeMedia } from "./index";

const CHUNK = 256;
const seed = () => 1 + Math.floor(Math.random() * 10_000);

/** `vault`: a vault stub that only records deleted recordings (used on the refusal paths). */
async function rig(opts: { vault?: boolean } = {}) {
  const peerUserId = crypto.randomUUID();
  const conversationId = crypto.randomUUID();
  const groupId = crypto.randomUUID();
  const attachmentId = crypto.randomUUID();
  const creates: Record<string, unknown>[] = [];
  const wire = new Map<number, Uint8Array>();
  let created: { size: number; chunkCount: number } | null = null;
  const api = {
    create: async (b: { sizeBytes: number }) => {
      creates.push({ ...b });
      created = { size: b.sizeBytes, chunkCount: Math.ceil(b.sizeBytes / CHUNK) };
      return { attachmentId, chunkSizeBytes: CHUNK, chunkCount: created.chunkCount, expiresAt: new Date(Date.now() + 86_400_000).toISOString() };
    },
    putChunk: async (_id: string, i: number, c: Uint8Array) => void wire.set(i, new Uint8Array(c)),
    complete: async () => undefined,
    getStatus: async () => ({ attachmentId, sizeBytes: created?.size ?? 0, chunkSizeBytes: CHUNK, chunkCount: created?.chunkCount ?? 0, uploadedChunks: [...wire.keys()], status: "uploading", expiresAt: new Date(Date.now() + 86_400_000).toISOString() }),
    getAnonymousChunk: async () => new Uint8Array(),
    downloadComplete: async () => undefined,
    delete: async () => undefined,
  } as unknown as AttachmentsApi;
  const identity = new MemoryIdentityStore();
  identity.local = { userId: crypto.randomUUID(), deviceId: crypto.randomUUID(), username: "me", registrationId: 1, identityKeyPublic: new Uint8Array(32) };
  const conversations = new MemoryConversationStore();
  await conversations.upsert({ id: conversationId, peerUserId, peerUsername: "peer", peerDeviceId: crypto.randomUUID(), lastMessagePreview: "", lastMessageAt: 0, unreadCount: 0 });
  const messages = new MemoryMessageStore();
  const attachments = new MemoryAttachmentStore();
  const files = new Map<string, Uint8Array>();
  const scrubbed: string[] = [];
  const signals: string[] = [];
  const vault = { scrubPlaintextSource: async (uri: string | undefined | null) => void (uri && scrubbed.push(uri)) };
  const media = new MediaTransferService(
    api,
    messages,
    attachments,
    conversations,
    identity,
    async (_c, p) => {
      signals.push(p);
      return { envelopeId: crypto.randomUUID() };
    },
    {
      openExistingFile: async (uri) => {
        const b = files.get(uri);
        if (!b) throw new Error("missing");
        return new MemoryRandomAccessFile(new Uint8Array(b));
      },
      createOutputFile: async (id, _e, size) => ({ file: new MemoryRandomAccessFile(new Uint8Array(size)), uri: `mem://out/${id}` }),
    },
    {
      clock: () => 50_000,
      ...(opts.vault ? { mediaVault: vault as never } : {}),
      sendGroupPlaintext: async (_g, p) => {
        signals.push(p);
        return { envelopeIds: [crypto.randomUUID()] };
      },
    },
  );
  /** Decrypts the uploaded chunks with the key from the sent descriptor. */
  const uploaded = (): Uint8Array => {
    const parsed = parseSignalPlaintext(signals[0]!);
    if (parsed.kind !== "media") throw new Error("expected media");
    const p = parsed.payload;
    const key = Buffer.from(p.key, "base64url");
    const noncePrefix = Buffer.from(p.noncePrefix, "base64url");
    const out: number[] = [];
    for (let i = 0; i < p.chunkCount; i++) {
      out.push(...decryptChunk({ key, noncePrefix, attachmentId: p.attachmentId, chunkIndex: i, chunkCount: p.chunkCount, plaintextSize: p.size, ciphertext: wire.get(i)! }));
    }
    return new Uint8Array(out);
  };
  return { media, api, messages, attachments, files, scrubbed, signals, creates, wire, uploaded, conversationId, groupId, peerUserId, attachmentId };
}

const clean = async (b: Uint8Array, mime: string) => {
  const v = await sanitizeMedia(new MemoryRandomAccessFile(new Uint8Array(b)), mime);
  return v.read(0, v.size);
};

describe.each([
  { name: "1:1", group: false },
  { name: "group", group: true },
])("media send strips metadata — $name", ({ group }) => {
  it("uploads only the stripped bytes; descriptor and create request carry no name or date", async () => {
    const r = await rig();
    const dirty = dirtyRecording({ kind: "video", moovFirst: true, seed: seed() });
    const uri = `mem://rec/${crypto.randomUUID()}.mp4`;
    r.files.set(uri, dirty);
    await r.media.sendOutgoingMedia({ conversationId: group ? r.groupId : r.conversationId, uri, kind: "video", mimeType: "video/mp4", durationMs: 800, ...(group ? { groupId: r.groupId } : {}) });

    const bytes = r.uploaded();
    expect(containsPrivateMarkers(bytes)).toEqual([]);
    expect(await auditMp4(new MemoryRandomAccessFile(bytes))).toEqual([]);
    expect(Buffer.from(bytes).equals(Buffer.from(await clean(dirty, "video/mp4")))).toBe(true);
    expect(r.creates).toEqual([group ? { groupId: r.groupId, sizeBytes: bytes.length } : { recipientUserId: r.peerUserId, sizeBytes: bytes.length }]);
    const parsed = parseSignalPlaintext(r.signals[0]!);
    if (parsed.kind !== "media") throw new Error("expected media");
    expect(parsed.payload.size).toBe(bytes.length);
    expect(parsed.payload.fileName).toBeUndefined();
    expect(parsed.payload.caption).toBeUndefined();
    expect(r.signals[0]).not.toContain(uri);
    expect(r.signals[0]).not.toContain("50000");
    const row = await r.attachments.get(r.attachmentId);
    expect(row?.plainSizeBytes).toBe(bytes.length);
  });

  it("refuses what it cannot strip: no row, no upload, nothing sent, recording deleted, user-facing text", async () => {
    const r = await rig({ vault: true });
    const uri = `mem://rec/${crypto.randomUUID()}.m4a`;
    r.files.set(uri, patternBytes(2_000, seed()));
    const err = await r.media
      .sendOutgoingMedia({ conversationId: group ? r.groupId : r.conversationId, uri, kind: "voice", mimeType: "audio/mp4", ...(group ? { groupId: r.groupId } : {}) })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(MetadataStripError);
    expect((err as Error).message).toBe(METADATA_STRIP_FAILED_TEXT);
    expect(r.creates).toEqual([]);
    expect(r.wire.size).toBe(0);
    expect(r.signals).toEqual([]);
    expect(r.messages.messages.size).toBe(0);
    expect(r.attachments.rows.size).toBe(0);
    expect(r.scrubbed).toEqual([uri]);
  });

  it("a resumed upload re-strips the source (same bytes); a source that no longer matches is failed, not uploaded", async () => {
    for (const mismatch of [false, true]) {
      const r = await rig({ vault: mismatch });
      const dirty = dirtyRecording({ kind: "voice", seed: seed() });
      const want = await clean(dirty, "audio/mp4");
      const uri = `mem://rec/${crypto.randomUUID()}.m4a`;
      r.files.set(uri, dirty);
      const messageId = crypto.randomUUID();
      const conversationId = group ? r.groupId : r.conversationId;
      await r.messages.insert({ id: messageId, clientId: crypto.randomUUID(), conversationId, direction: "outgoing", kind: "voice", plaintext: "", status: "uploading", senderDeviceId: "d", createdAt: 1, attachmentId: r.attachmentId });
      const size = mismatch ? dirty.length : want.length; // a pre-round-7 row counted the unstripped size
      const row: LocalAttachment = {
        attachmentId: r.attachmentId,
        messageId,
        kind: "voice",
        mimeType: "audio/mp4",
        plainSizeBytes: size,
        chunkSize: CHUNK,
        chunkCount: Math.ceil(size / CHUNK),
        mediaKey: generateMediaKey(),
        noncePrefix: generateNoncePrefix(),
        sourceUri: uri,
        localUri: uri,
        ...(group ? { groupId: r.groupId } : {}),
        transferState: "uploading",
        uploadedChunks: [],
        downloadedChunks: [],
        createdAt: 1,
        updatedAt: 1,
      };
      await r.attachments.upsert(row);
      await r.api.create({ ...(group ? { groupId: r.groupId } : { recipientUserId: r.peerUserId }), sizeBytes: size }, "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=");
      await r.media.resumeInterrupted();
      if (mismatch) {
        expect(r.wire.size).toBe(0);
        expect(r.signals).toEqual([]);
        expect((await r.messages.getById(messageId))?.status).toBe("failed");
        expect((await r.attachments.get(r.attachmentId))?.transferState).toBe("failed");
        expect(r.scrubbed).toContain(uri);
      } else {
        expect(Buffer.from(r.uploaded()).equals(Buffer.from(want))).toBe(true);
      }
    }
  });
});
