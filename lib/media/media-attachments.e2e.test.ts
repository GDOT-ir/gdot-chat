/**
 * GC-15 API + E2E test: photos and files, Alice → opaque relay (mock AttachmentsController API)
 * → Bob, the same for 1:1 and group sends.
 *  - What the relay stores is ciphertext; what Bob decrypts is the metadata-free file.
 *  - The Signal descriptor carries kind, the original (sanitized) file name and the encrypted
 *    preview; Bob stores them; a too-big preview is dropped.
 *  - Files that cannot be cleaned are refused unless the user confirmed (`allowUnchecked`);
 *    a resumed upload honours the same choice.
 *  - Bob can open the file (in-memory decrypt / temporary named copy) and deleting the
 *    attachment's files removes that copy too.
 * Fresh ids, stores and fixtures per test.
 */
import { strFromU8, unzipSync, zipSync } from "fflate";
import { describe, expect, it } from "vitest";

import type { AttachmentsApi } from "@/lib/api/attachments-api";
import { base64UrlToBytes } from "@/lib/crypto/encoding";
import { generateMediaKey, generateNoncePrefix } from "@/lib/crypto/media-aead";
import { decryptFixedSlotCipherToPlaintext } from "@/lib/media/media-at-rest";
import { MediaPlaybackVault, MemoryVaultFileAccess } from "@/lib/media/media-playback-vault";
import { MediaTransferService, type SendMediaInput } from "@/lib/media/media-transfer";
import { MemoryRandomAccessFile } from "@/lib/media/random-access-file";
import { MetadataStripError, UncleanableFileError } from "@/lib/media/sanitize";
import { auditImage } from "@/lib/media/sanitize/image";
import { auditOffice } from "@/lib/media/sanitize/office";
import { auditPdf } from "@/lib/media/sanitize/pdf";
import { MAX_THUMBNAIL_BYTES, mediaPreviewLabel, parseSignalPlaintext, type MediaPayload } from "@/lib/protocol/payload";
import {
  buildJpeg,
  buildPdf,
  containsDocumentMarkers,
  containsPrivateMarkers,
  officeParts,
  patternBytes,
} from "@/lib/test/media-fixtures";
import {
  MemoryAttachmentStore,
  MemoryConversationStore,
  MemoryIdentityStore,
  MemoryMessageStore,
} from "@/lib/test/memory-stores";

const CHUNK = 512;
const seed = () => 1 + Math.floor(Math.random() * 10_000);

function relayApi() {
  const relay = new Map<string, Map<number, Uint8Array>>();
  const meta = new Map<string, { size: number; chunkCount: number }>();
  const creates: Record<string, unknown>[] = [];
  const api = {
    create: async (b: { sizeBytes: number }) => {
      creates.push({ ...b });
      const attachmentId = crypto.randomUUID();
      const chunkCount = Math.ceil(b.sizeBytes / CHUNK);
      meta.set(attachmentId, { size: b.sizeBytes, chunkCount });
      relay.set(attachmentId, new Map());
      return { attachmentId, chunkSizeBytes: CHUNK, chunkCount, expiresAt: new Date(Date.now() + 86_400_000).toISOString() };
    },
    putChunk: async (id: string, i: number, c: Uint8Array) => void relay.get(id)!.set(i, new Uint8Array(c)),
    complete: async () => undefined,
    getStatus: async (id: string) => ({
      attachmentId: id,
      sizeBytes: meta.get(id)!.size,
      chunkSizeBytes: CHUNK,
      chunkCount: meta.get(id)!.chunkCount,
      uploadedChunks: [...relay.get(id)!.keys()],
      status: "ready",
      expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
    }),
    getAnonymousChunk: async (id: string, i: number) => relay.get(id)!.get(i)!,
    downloadComplete: async () => undefined,
    delete: async () => undefined,
  } as unknown as AttachmentsApi;
  return { api, relay, creates };
}

async function pair(group: boolean) {
  const { api, relay, creates } = relayApi();
  const groupId = crypto.randomUUID();
  const alice = { userId: crypto.randomUUID(), deviceId: crypto.randomUUID() };
  const bob = { userId: crypto.randomUUID(), deviceId: crypto.randomUUID() };

  const aliceIdentity = new MemoryIdentityStore();
  aliceIdentity.local = { ...alice, username: "alice", registrationId: 1, identityKeyPublic: new Uint8Array(32) };
  const aliceConvs = new MemoryConversationStore();
  const aliceConvId = crypto.randomUUID();
  await aliceConvs.upsert({ id: aliceConvId, peerUserId: bob.userId, peerUsername: "bob", peerDeviceId: bob.deviceId, lastMessagePreview: "", lastMessageAt: 0, unreadCount: 0 });
  const aliceMessages = new MemoryMessageStore();
  const aliceAttachments = new MemoryAttachmentStore();
  const aliceFiles = new MemoryVaultFileAccess();
  const aliceVault = new MediaPlaybackVault({ files: aliceFiles });
  const sources = new Map<string, Uint8Array>();
  const signals: string[] = [];
  const aliceSvc = new MediaTransferService(
    api,
    aliceMessages,
    aliceAttachments,
    aliceConvs,
    aliceIdentity,
    async (_c, p) => {
      signals.push(p);
      return { envelopeId: crypto.randomUUID() };
    },
    {
      openExistingFile: async (uri) => {
        const b = sources.get(uri) ?? aliceFiles.durable.get(uri) ?? aliceFiles.tmp.get(uri);
        if (!b) throw new Error(`missing ${uri}`);
        return new MemoryRandomAccessFile(new Uint8Array(b));
      },
      createOutputFile: async () => {
        throw new Error("alice sends only");
      },
    },
    {
      clock: () => 10_000,
      mediaVault: aliceVault,
      sendGroupPlaintext: async (_g, p) => {
        signals.push(p);
        return { envelopeIds: [crypto.randomUUID()] };
      },
    },
  );
  // Sources are deleted after sending (scrubPlaintextSource → files.deleteFile).
  const origDelete = aliceFiles.deleteFile.bind(aliceFiles);
  aliceFiles.deleteFile = async (uri: string) => {
    sources.delete(uri);
    await origDelete(uri);
  };

  const bobIdentity = new MemoryIdentityStore();
  bobIdentity.local = { ...bob, username: "bob", registrationId: 2, identityKeyPublic: new Uint8Array(32) };
  const bobConvs = new MemoryConversationStore();
  const bobConvId = group ? groupId : crypto.randomUUID();
  await bobConvs.upsert({ id: bobConvId, peerUserId: alice.userId, peerUsername: "alice", peerDeviceId: alice.deviceId, lastMessagePreview: "", lastMessageAt: 0, unreadCount: 0 });
  const bobMessages = new MemoryMessageStore();
  const bobAttachments = new MemoryAttachmentStore();
  const bobFiles = new MemoryVaultFileAccess();
  const bobVault = new MediaPlaybackVault({ files: bobFiles });
  const bobSvc = new MediaTransferService(
    api,
    bobMessages,
    bobAttachments,
    bobConvs,
    bobIdentity,
    async () => ({ envelopeId: crypto.randomUUID() }),
    {
      openExistingFile: async () => {
        throw new Error("bob receives only");
      },
      createOutputFile: async (id, _e, size) => {
        const file = new MemoryRandomAccessFile(new Uint8Array(size));
        const uri = bobFiles.durableUri(id);
        // Keep the vault's copy in sync with what the download writes.
        const write = file.write.bind(file);
        file.write = async (o: number, b: Uint8Array) => {
          await write(o, b);
          bobFiles.durable.set(uri, file.bytes());
        };
        return { file, uri };
      },
    },
  );

  const send = async (bytes: Uint8Array, input: Omit<SendMediaInput, "conversationId" | "uri" | "groupId">) => {
    const uri = `mem://picked/${crypto.randomUUID()}`;
    sources.set(uri, bytes);
    signals.length = 0;
    await aliceSvc.sendOutgoingMedia({
      conversationId: group ? groupId : aliceConvId,
      uri,
      ...(group ? { groupId } : {}),
      ...input,
    });
    const parsed = parseSignalPlaintext(signals[0]!);
    if (parsed.kind !== "media") throw new Error("expected a media descriptor");
    return { uri, payload: parsed.payload, signal: signals[0]! };
  };

  const receive = async (payload: MediaPayload) => {
    await bobSvc.ingestIncomingMedia({
      conversation: (await bobConvs.getById(bobConvId))!,
      payload,
      senderDeviceId: alice.deviceId,
      senderUserId: alice.userId,
      serverEnvelopeId: crypto.randomUUID(),
      createdAt: 20_000,
      messageType: group ? 4 : 3,
    });
    await bobSvc.downloadAttachment(payload.attachmentId);
    const row = (await bobAttachments.get(payload.attachmentId))!;
    const plain = decryptFixedSlotCipherToPlaintext({
      key: base64UrlToBytes(payload.key),
      noncePrefix: base64UrlToBytes(payload.noncePrefix),
      attachmentId: payload.attachmentId,
      plainSize: payload.size,
      chunkSize: payload.chunkSize,
      chunkCount: payload.chunkCount,
      fileBytes: bobFiles.durable.get(bobFiles.durableUri(payload.attachmentId))!,
    });
    return { row, plain };
  };

  return { api, aliceSvc, aliceMessages, aliceConvId, send, receive, relay, creates, sources, aliceAttachments, aliceVault, aliceFiles, bobAttachments, bobMessages, bobConvs, bobConvId, bobVault, bobFiles, groupId, bob };
}

const relayHas = (relay: Map<string, Map<number, Uint8Array>>, id: string, marker: Uint8Array) => {
  const all = Buffer.concat([...relay.get(id)!.values()].map((c) => Buffer.from(c)));
  return all.includes(Buffer.from(marker));
};

describe.each([
  { name: "1:1", group: false },
  { name: "group", group: true },
])("photos and files over the relay — $name", ({ group }) => {
  it("photo: clean JPEG on the wire, name + encrypted preview in the descriptor, Bob gets both", async () => {
    const p = await pair(group);
    // What the app hands over after re-encoding is upright (orientation 1); the strip + audit
    // still removes any metadata that would have slipped through.
    const dirty = buildJpeg({ dirty: true, seed: seed() });
    const thumb = patternBytes(900, seed());
    const { uri, payload, signal } = await p.send(dirty, {
      kind: "image",
      mimeType: "image/jpeg",
      fileName: "../../DCIM/IMG_0042.jpg",
      width: 1200,
      height: 900,
      thumbnail: thumb,
    });
    expect(payload.kind).toBe("image");
    expect(payload.fileName).toBe("IMG_0042.jpg");
    expect(base64UrlToBytes(payload.thumb!)).toEqual(thumb);
    expect(signal).not.toContain(uri);
    expect(p.creates[0]).toEqual(group ? { groupId: p.groupId, sizeBytes: payload.size } : { recipientUserId: p.bob.userId, sizeBytes: payload.size });
    expect(relayHas(p.relay, payload.attachmentId, dirty.subarray(0, 64))).toBe(false);
    expect(p.sources.has(uri)).toBe(false); // the picked copy is gone

    const sent = (await p.aliceAttachments.get(payload.attachmentId))!;
    expect(sent.kind).toBe("image");
    expect(sent.fileName).toBe("IMG_0042.jpg");
    expect(sent.thumbnail).toEqual(thumb);
    expect(sent.atRestEncrypted).toBe(true);
    const aliceView = await p.aliceVault.readPlaintext(sent);
    expect(containsPrivateMarkers(aliceView)).toEqual([]);

    const { row, plain } = await p.receive(payload);
    expect(containsPrivateMarkers(plain)).toEqual([]);
    expect(auditImage(plain)).toEqual([]);
    expect(plain).toEqual(aliceView);
    expect(row.kind).toBe("image");
    expect(row.fileName).toBe("IMG_0042.jpg");
    expect(row.thumbnail).toEqual(thumb);
    expect(row.transferState).toBe("available");
    const msgs = await p.bobMessages.listByConversation(p.bobConvId, 50);
    expect(msgs.map((m) => m.kind)).toEqual(["image"]);
    expect((await p.bobConvs.getById(p.bobConvId))?.lastMessagePreview).toBe(mediaPreviewLabel("image"));
    expect(await p.bobVault.readPlaintext(row)).toEqual(plain);
  });

  it("a rotated photo that was not re-encoded is refused (fail closed), nothing uploaded", async () => {
    const p = await pair(group);
    const err = await p
      .send(buildJpeg({ dirty: true, orientation: 6, seed: seed() }), { kind: "image", mimeType: "image/jpeg", fileName: "r.jpg" })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(MetadataStripError);
    expect(err).not.toBeInstanceOf(UncleanableFileError);
    expect(p.creates).toEqual([]);
  });

  it("an oversized preview is not sent (the descriptor must fit the relay envelope)", async () => {
    const p = await pair(group);
    const { payload } = await p.send(buildJpeg({ seed: seed() }), {
      kind: "image",
      mimeType: "image/jpeg",
      fileName: "big.jpg",
      thumbnail: patternBytes(MAX_THUMBNAIL_BYTES + 1, seed()),
    });
    expect(payload.thumb).toBeUndefined();
    const { row } = await p.receive(payload);
    expect(row.thumbnail).toBeUndefined();
  });

  it("PDF and Office files: metadata-free on arrival, original names kept, Bob can open them", async () => {
    const p = await pair(group);
    const pdf = buildPdf({ dirty: true, incremental: true });
    const docxParts = officeParts("docx", true);
    const docx = zipSync(Object.fromEntries(Object.entries(docxParts).map(([k, v]) => [k, [v, { mtime: new Date(2024, 4, 6) }]])));
    for (const [bytes, name, mime, audit] of [
      [pdf, "Quarterly report.pdf", "application/pdf", auditPdf],
      [docx, "Notes – final.docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document", auditOffice],
    ] as const) {
      const { payload } = await p.send(bytes, { kind: "file", mimeType: mime, fileName: name });
      expect(payload.kind).toBe("file");
      expect(payload.fileName).toBe(name);
      const { row, plain } = await p.receive(payload);
      expect(audit(plain)).toEqual([]);
      const visible = name.endsWith(".docx")
        ? new TextEncoder().encode(Object.values(unzipSync(plain)).map((x) => strFromU8(x)).join("\n"))
        : plain;
      expect(containsDocumentMarkers(visible)).toEqual([]);
      expect(row.kind).toBe("file");
      expect(row.fileName).toBe(name);
      expect(row.metadataUnchecked).toBeFalsy();

      // Open / save: a temporary copy under the original name, removed with the attachment.
      const shareUri = await p.bobVault.materializeForShare(row);
      expect(decodeURIComponent(shareUri)).toContain(name);
      expect(p.bobFiles.tmp.get(shareUri)).toEqual(plain);
      await p.bobVault.deleteAttachmentFiles(row);
      expect(p.bobFiles.tmp.has(shareUri)).toBe(false);
      expect(p.bobFiles.durable.has(p.bobFiles.durableUri(row.attachmentId))).toBe(false);
    }
    expect((await p.bobConvs.getById(p.bobConvId))?.lastMessagePreview).toBe(mediaPreviewLabel("file"));
  });

  it("a file that cannot be cleaned is refused (nothing uploaded) unless the user confirmed", async () => {
    const p = await pair(group);
    const unknown = patternBytes(4_000, seed());
    const err = await p.send(unknown, { kind: "file", mimeType: "application/x-thing", fileName: "data.bin" }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(UncleanableFileError);
    expect(err).toBeInstanceOf(MetadataStripError);
    expect(p.creates).toEqual([]);

    const { payload } = await p.send(unknown, { kind: "file", mimeType: "application/x-thing", fileName: "data.bin", allowUnchecked: true });
    const sent = (await p.aliceAttachments.get(payload.attachmentId))!;
    expect(sent.metadataUnchecked).toBe(true);
    const { plain } = await p.receive(payload);
    expect(plain).toEqual(unknown);
  });
});

describe("resumed uploads keep the user's choice", () => {
  it.each([
    { unchecked: true, uploads: true },
    { unchecked: false, uploads: false },
  ])("an interrupted file upload with metadataUnchecked=$unchecked resumes=$uploads", async ({ unchecked, uploads }) => {
    const p = await pair(false);
    const bytes = patternBytes(3_000, seed());
    const uri = `mem://picked/${crypto.randomUUID()}`;
    p.sources.set(uri, bytes);
    const created = await p.api.create({ recipientUserId: p.bob.userId, sizeBytes: bytes.length }, "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=");
    const messageId = crypto.randomUUID();
    await p.aliceMessages.insert({ id: messageId, clientId: crypto.randomUUID(), conversationId: p.aliceConvId, direction: "outgoing", kind: "file", plaintext: "", status: "uploading", senderDeviceId: "d", createdAt: 1, attachmentId: created.attachmentId });
    await p.aliceAttachments.upsert({
      attachmentId: created.attachmentId,
      messageId,
      kind: "file",
      mimeType: "application/x-thing",
      fileName: "resume.bin",
      metadataUnchecked: unchecked,
      plainSizeBytes: bytes.length,
      chunkSize: created.chunkSizeBytes,
      chunkCount: created.chunkCount,
      mediaKey: generateMediaKey(),
      noncePrefix: generateNoncePrefix(),
      sourceUri: uri,
      localUri: uri,
      transferState: "uploading",
      uploadedChunks: [],
      downloadedChunks: [],
      createdAt: 1,
      updatedAt: 1,
    });
    await p.aliceSvc.resumeInterrupted();
    const row = await p.aliceAttachments.get(created.attachmentId);
    if (uploads) {
      expect(p.relay.get(created.attachmentId)!.size).toBe(created.chunkCount);
      expect(row?.transferState).toBe("available");
      expect(row?.fileName).toBe("resume.bin");
    } else {
      expect(p.relay.get(created.attachmentId)!.size).toBe(0);
      expect(row?.transferState).toBe("failed");
      expect((await p.aliceMessages.getById(messageId))?.status).toBe("failed");
      expect(p.sources.has(uri)).toBe(false);
    }
  });

  it("voice never takes the unchecked path", async () => {
    const p = await pair(false);
    const err = await p.send(patternBytes(2_000, seed()), { kind: "voice", mimeType: "audio/mp4", allowUnchecked: true }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(MetadataStripError);
    expect(p.creates).toEqual([]);
  });
});
